package core

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"omni_money/backend/models"
	"omni_money/backend/validation"
)

var (
	ErrMCPDraftConflict = errors.New("draft request ID reused with different content")
	ErrMCPDraftFull     = errors.New("draft inbox full")
	ErrMCPDraftInvalid  = errors.New("invalid draft")
)

const (
	maxPendingMCPDrafts     = 32
	maxPendingMCPDraftBytes = 64 << 20 // includes metadata and base64 attachments
	maxMCPDraftReceipts     = 65_536
	// A production connection expires with its consenting session (at most
	// seven days). Keep receipts longer so a live grant cannot replay a draft
	// after pruning, even if the owner has already reviewed it.
	mcpDraftReceiptLifetime = 8 * 24 * time.Hour
)

// draftScalars is a positive projection: adding a new ledger operation to
// TransactionRequest does not implicitly grant that operation to MCP.
func draftScalars(req models.TransactionRequest) (models.TransactionRequest, error) {
	if req.Tags != nil || req.NewTagPaths != nil || req.DeleteImageIDs != nil || req.LinkAddIDs != nil || req.LinkRemoveIDs != nil {
		return models.TransactionRequest{}, ErrMCPDraftInvalid
	}
	scalars := models.TransactionRequest{
		Account: req.Account, Date: req.Date, Time: req.Time, Item: req.Item,
		Type: req.Type, Amount: req.Amount, Memo: req.Memo,
	}
	if len(req.Date) != len("2006-01-02") || (req.Time != "" && len(req.Time) != len("15:04")) {
		return models.TransactionRequest{}, ErrMCPDraftInvalid
	}
	if _, err := parseTransactionDate(req.Date, req.Time); err != nil {
		return models.TransactionRequest{}, ErrMCPDraftInvalid
	}
	if err := validateTransactionData(scalars); err != nil {
		return models.TransactionRequest{}, fmt.Errorf("%w: %v", ErrMCPDraftInvalid, err)
	}
	if strings.TrimSpace(req.Account) == "" || strings.TrimSpace(req.Item) == "" {
		return models.TransactionRequest{}, ErrMCPDraftInvalid
	}
	return scalars, nil
}

// The isolated ingress sanitizer supplies re-encoded JPEG/PNG, never client
// originals. Check the envelope and byte bounds without invoking a pixel
// decoder in the submitting server process.
func validateMCPDraftImages(images []models.TransactionImageRequest) error {
	if len(images) > models.MaxMCPDraftImages {
		return ErrMCPDraftInvalid
	}
	var total int
	for _, img := range images {
		if len(img.Filename) > maxImageFilenameBytes || (img.MimeType != "image/png" && img.MimeType != "image/jpeg") {
			return ErrMCPDraftInvalid
		}
		filename, _, err := normalizeImageMetadata(img.Filename, img.MimeType)
		if err != nil || filename != img.Filename {
			return ErrMCPDraftInvalid
		}
		if img.Data == "" || len(img.Data) > base64.StdEncoding.EncodedLen(models.MaxMCPDraftImageBytes) || strings.ContainsAny(img.Data, "\r\n") {
			return ErrMCPDraftInvalid
		}
		raw, err := base64.StdEncoding.Strict().DecodeString(img.Data)
		if err != nil || len(raw) > models.MaxMCPDraftImageBytes || http.DetectContentType(raw) != img.MimeType {
			return ErrMCPDraftInvalid
		}
		total += len(raw)
		if total > models.MaxMCPDraftTotalImageBytes {
			return ErrMCPDraftInvalid
		}
	}
	return nil
}

// SubmitMCPDraft is a write-only receipt. The caller supplies the authorized
// vault-bound service and stable connection ID; neither is chosen by the tool
// arguments. No query depends on the suggested account or other ledger data.
func (s *Service) SubmitMCPDraft(ctx context.Context, connectionID, requestID string, req models.TransactionRequest) error {
	if connectionID == "" || len(connectionID) > 128 || !ValidSaveRequestID(requestID) || requestID == "00000000-0000-0000-0000-000000000000" || !validation.ValidDraftLabels(req.Account, req.Item) {
		return ErrMCPDraftInvalid
	}
	db, err := s.database()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	scalars, err := draftScalars(req)
	if err != nil {
		return err
	}
	if err := validateMCPDraftImages(req.Images); err != nil {
		return err
	}
	metadata, err := json.Marshal(scalars)
	if err != nil {
		return err
	}
	var images []byte
	if len(req.Images) != 0 {
		images, err = json.Marshal(req.Images)
		if err != nil {
			return err
		}
	}
	requestKey := sha256.Sum256([]byte(connectionID + "\x00" + requestID))
	requestHash := mcpDraftPayloadHash(metadata, images)

	tx, err := beginLedgerWrite(ctx, db)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now()
	cutoff := now.Add(-mcpDraftReceiptLifetime).Unix()
	var previous []byte
	err = tx.QueryRowContext(ctx, "SELECT request_hash FROM mcp_draft_receipts WHERE request_key = ? AND accepted_at > ?",
		requestKey[:], cutoff).Scan(&previous)
	if err == nil {
		if !bytes.Equal(requestHash, previous) {
			return ErrMCPDraftConflict
		}
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var count, size int64
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(length(metadata) + COALESCE(length(images), 0)), 0)
		FROM mcp_pending_drafts`).Scan(&count, &size); err != nil {
		return err
	}
	if count >= maxPendingMCPDrafts || size+int64(len(metadata)+len(images)) > maxPendingMCPDraftBytes {
		return ErrMCPDraftFull
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM mcp_draft_receipts WHERE accepted_at <= ?", cutoff); err != nil {
		return err
	}
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM mcp_draft_receipts").Scan(&count); err != nil {
		return err
	}
	if count >= maxMCPDraftReceipts {
		return ErrMCPDraftFull
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO mcp_draft_receipts(request_key, request_hash, accepted_at) VALUES (?, ?, ?)",
		requestKey[:], requestHash, now.Unix()); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO mcp_pending_drafts(id, metadata, images, image_count, payload_hash) VALUES (?, ?, ?, ?, ?)",
		rand.Text(), metadata, images, len(req.Images), requestHash); err != nil {
		return err
	}
	return tx.Commit()
}

func mcpDraftPayloadHash(metadata, images []byte) []byte {
	hash := sha256.New()
	hash.Write(metadata)
	hash.Write([]byte{0}) // never a literal byte in JSON text
	hash.Write(images)
	return hash.Sum(nil)
}

func (s *Service) ListMCPDrafts(ctx context.Context) ([]models.MCPDraft, error) {
	db, err := s.database()
	if err != nil {
		return nil, err
	}
	// Never select the image column, even for an inbox at the byte limit.
	rows, err := db.QueryContext(ctx, "SELECT id, metadata, image_count, NULL, NULL FROM mcp_pending_drafts ORDER BY rowid LIMIT ?", maxPendingMCPDrafts)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	drafts := make([]models.MCPDraft, 0)
	for rows.Next() {
		draft, err := scanMCPDraft(rows, false)
		if err != nil {
			return nil, err
		}
		drafts = append(drafts, *draft)
	}
	return drafts, rows.Err()
}

func (s *Service) GetMCPDraft(ctx context.Context, id string) (*models.MCPDraft, error) {
	db, err := s.database()
	if err != nil {
		return nil, err
	}
	if len(id) < 26 || len(id) > 128 {
		return nil, sql.ErrNoRows
	}
	return scanMCPDraft(db.QueryRowContext(ctx, "SELECT id, metadata, image_count, images, payload_hash FROM mcp_pending_drafts WHERE id = ?", id), true)
}

func scanMCPDraft(row interface{ Scan(...any) error }, detail bool) (*models.MCPDraft, error) {
	var draft models.MCPDraft
	var metadata, images, payloadHash []byte
	if err := row.Scan(&draft.ID, &metadata, &draft.ImageCount, &images, &payloadHash); err != nil {
		return nil, err
	}
	if detail && ((draft.ImageCount == 0) != (images == nil) || !bytes.Equal(payloadHash, mcpDraftPayloadHash(metadata, images))) {
		return nil, ErrMCPDraftInvalid
	}
	var stored models.TransactionRequest
	if err := json.Unmarshal(metadata, &stored); err != nil {
		return nil, err
	}
	scalars, err := draftScalars(stored)
	if err != nil || stored.Images != nil || draft.ImageCount < 0 || draft.ImageCount > models.MaxMCPDraftImages {
		return nil, ErrMCPDraftInvalid
	}
	draft.Transaction = scalars
	if detail && draft.ImageCount > 0 {
		draft.Transaction.Images, err = decodeMCPDraftImages(images, draft.ImageCount)
		if err != nil {
			return nil, err
		}
	}
	return &draft, nil
}

// Do not unmarshal an entire array into a growing slice. Even a bounded blob
// in a corrupt/restored file could encode millions of tiny array elements.
func decodeMCPDraftImages(raw []byte, count int) ([]models.TransactionImageRequest, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := decoder.Token(); err != nil || tok != json.Delim('[') {
		return nil, ErrMCPDraftInvalid
	}
	images := make([]models.TransactionImageRequest, count) // count checked by scanMCPDraft
	for i := range images {
		if err := decoder.Decode(&images[i]); err != nil {
			return nil, ErrMCPDraftInvalid
		}
	}
	if tok, err := decoder.Token(); err != nil || tok != json.Delim(']') {
		return nil, ErrMCPDraftInvalid
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, ErrMCPDraftInvalid
	}
	if err := validateMCPDraftImages(images); err != nil {
		return nil, err
	}
	return images, nil
}

func (s *Service) ApproveMCPDraft(ctx context.Context, id string, edits *models.TransactionRequest) error {
	_, err := s.PromoteMCPDraft(ctx, id, edits)
	return err
}

func (s *Service) PromoteMCPDraft(ctx context.Context, id string, edits *models.TransactionRequest) (*models.TransactionResponse, error) {
	draft, err := s.GetMCPDraft(ctx, id)
	if err != nil {
		return nil, err
	}
	request := draft.Transaction
	if edits != nil {
		if edits.Images != nil {
			return nil, ErrMCPDraftInvalid
		}
		request, err = draftScalars(*edits)
		if err != nil {
			return nil, err
		}
		request.Images = draft.Transaction.Images
	}
	if !validation.ValidDraftLabels(request.Account, request.Item) {
		return nil, ErrMCPDraftInvalid
	}
	// Normal add validation (including the already sanitized attachments)
	// runs outside the writer. Pending draft contents are immutable.
	prepared, err := prepareTransactionInsertContext(ctx, request)
	if err != nil {
		return nil, err
	}
	db, err := s.database()
	if err != nil {
		return nil, err
	}
	tx, err := beginLedgerWrite(ctx, db)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Claim the still-pending draft in the same transaction as its ledger
	// promotion. A lost race can't insert; a ledger failure restores the draft.
	if err := deleteMCPDraft(ctx, tx, id); err != nil {
		return nil, err
	}
	saved, err := addPreparedTransactionIn(tx, prepared)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.autoSnapshot()
	return saved, nil
}

func (s *Service) DiscardMCPDraft(ctx context.Context, id string) error {
	db, err := s.database()
	if err != nil {
		return err
	}
	return deleteMCPDraft(ctx, db, id)
}

func deleteMCPDraft(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, id string) error {
	if len(id) < 26 || len(id) > 128 {
		return sql.ErrNoRows
	}
	result, err := db.ExecContext(ctx, "DELETE FROM mcp_pending_drafts WHERE id = ?", id)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return sql.ErrNoRows
	}
	return nil
}
