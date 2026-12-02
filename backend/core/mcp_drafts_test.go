package core

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"omni_money/backend/models"
)

func TestMCPDraftIsolationAndOwnerReview(t *testing.T) {
	ctx := t.Context()
	_, a := openCoreTestService(t, "vault-a")
	_, b := openCoreTestService(t, "vault-b")
	req := saveTestRequest()
	req.Account = "suggested-only"
	req.Memo = "<img onerror=alert(1)>"
	padded := req
	padded.Account += "\u00a0"
	if err := a.SubmitMCPDraft(ctx, "connection-a", saveTestID, padded); !errors.Is(err, ErrMCPDraftInvalid) {
		t.Fatalf("untrimmed MCP submission: %v", err)
	}
	req.Images = []models.TransactionImageRequest{imageRequest("receipt-1.png", "image/png", encodePNG(t))}
	csvBefore, err := a.BackupToCSV()
	if err != nil {
		t.Fatal(err)
	}
	if err := a.SubmitMCPDraft(ctx, "connection-a", saveTestID, req); err != nil {
		t.Fatal(err)
	}
	list, err := a.ListMCPDrafts(ctx)
	if err != nil || len(list) != 1 {
		t.Fatalf("drafts=%d error=%v", len(list), err)
	}
	summary := list[0]
	if summary.ID == saveTestID || summary.ImageCount != 1 || summary.Transaction.Images != nil || summary.Transaction.Memo != req.Memo {
		t.Fatalf("unexpected owner summary: %#v", summary)
	}
	encoded, err := json.Marshal(list)
	if err != nil || strings.Contains(string(encoded), req.Images[0].Data) || strings.Contains(string(encoded), `"images"`) {
		t.Fatalf("image exposed by list: %s, error=%v", encoded, err)
	}
	detail, err := a.GetMCPDraft(ctx, summary.ID)
	if err != nil || !slices.Equal(detail.Transaction.Images, req.Images) {
		t.Fatalf("owner detail images: %v", err)
	}
	empty, err := b.ListMCPDrafts(ctx)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("other vault drafts=%v, %v", empty, err)
	}
	if _, err := b.GetMCPDraft(ctx, summary.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("other vault read: %v", err)
	}
	if err := b.ApproveMCPDraft(ctx, summary.ID, nil); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("other vault approval: %v", err)
	}
	if err := b.DiscardMCPDraft(ctx, summary.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("other vault discard: %v", err)
	}
	history, err := a.GetBalanceHistory()
	if err != nil || len(history.Accounts) != 0 {
		t.Fatalf("draft influenced balances: %v, %v", history, err)
	}
	csvAfter, err := a.BackupToCSV()
	if err != nil || csvBefore != csvAfter {
		t.Fatalf("draft changed ledger CSV: %v", err)
	}
	edits := saveTestRequest()
	edits.Item = "corrected item"
	edits.Account = "reviewed account"
	edits.Time = "09:13"
	edits.Amount = 765
	padded = edits
	padded.Item = "\u3000" + edits.Item
	if err := a.ApproveMCPDraft(ctx, summary.ID, &padded); !errors.Is(err, ErrMCPDraftInvalid) {
		t.Fatalf("untrimmed approval: %v", err)
	}
	injected := edits
	injected.Images = []models.TransactionImageRequest{imageRequest("new.png", "image/png", encodePNG(t))}
	if err := a.ApproveMCPDraft(ctx, summary.ID, &injected); !errors.Is(err, ErrMCPDraftInvalid) {
		t.Fatalf("edit attempted to replace normalized attachment: %v", err)
	}
	if err := a.ApproveMCPDraft(ctx, summary.ID, &edits); err != nil {
		t.Fatal(err)
	}
	transactions, err := a.GetTransactions("", "")
	if err != nil || len(transactions) != 1 {
		t.Fatalf("approved transaction count=%d: %v", len(transactions), err)
	}
	got := transactions[0]
	if got.Account != edits.Account || got.Item != edits.Item || got.Date != edits.Date+" "+edits.Time+":00" || got.Amount != edits.Amount || got.Balance != -edits.Amount {
		t.Fatalf("edited transaction/balance: %#v", got)
	}
	imgs, err := a.GetTransactionImages(got.ID)
	if err != nil || len(imgs) != 1 || imgs[0].DataURL != "data:image/png;base64,"+req.Images[0].Data {
		t.Fatalf("approved attachments=%v, %v", imgs, err)
	}
	if err := a.SubmitMCPDraft(ctx, "connection-a", saveTestID, req); err != nil {
		t.Fatalf("original payload retry after edited approval: %v", err)
	}
	if err := a.SubmitMCPDraft(ctx, "connection-a", saveTestID, edits); !errors.Is(err, ErrMCPDraftConflict) {
		t.Fatalf("changed retry after approval: %v", err)
	}
	if drafts, err := a.ListMCPDrafts(ctx); err != nil || len(drafts) != 0 {
		t.Fatalf("retry recreated reviewed draft: %#v, %v", drafts, err)
	}
}

func TestMCPDraftConcurrentSubmitAndApproveExactlyOnce(t *testing.T) {
	_, s := openCoreTestService(t, "races")
	ctx := t.Context()
	req := saveTestRequest()
	race := func(action func() error) []error {
		var wg sync.WaitGroup
		start := make(chan struct{})
		results := make([]error, 6)
		for i := range results {
			wg.Go(func() {
				<-start
				results[i] = action()
			})
		}
		close(start)
		wg.Wait()
		return results
	}
	for _, err := range race(func() error { return s.SubmitMCPDraft(ctx, "connection", saveTestID, req) }) {
		if err != nil {
			t.Fatal(err)
		}
	}
	list, err := s.ListMCPDrafts(ctx)
	if err != nil || len(list) != 1 {
		t.Fatalf("concurrent identical retries: %v, %v", list, err)
	}
	var approvals int
	for _, err := range race(func() error { return s.ApproveMCPDraft(ctx, list[0].ID, nil) }) {
		switch {
		case err == nil:
			approvals++
		case errors.Is(err, sql.ErrNoRows):
		default:
			t.Fatal(err)
		}
	}
	txs, err := s.GetTransactions("", "")
	if err != nil || approvals != 1 || len(txs) != 1 || txs[0].Balance != -req.Amount {
		t.Fatalf("approvals=%d transactions=%v: %v", approvals, txs, err)
	}
}

func TestMCPDraftCredentialBindingAndDurableDiscard(t *testing.T) {
	instance, s := openCoreTestService(t, "replay")
	ctx := t.Context()
	req := saveTestRequest()
	for _, conn := range []string{"connection-a", "connection-b"} {
		if err := s.SubmitMCPDraft(ctx, conn, saveTestID, req); err != nil {
			t.Fatal(err)
		}
	}
	list, err := s.ListMCPDrafts(ctx)
	if err != nil || len(list) != 2 || list[0].ID == list[1].ID {
		t.Fatalf("independent connections: %v, %v", list, err)
	}
	if err := s.DiscardMCPDraft(ctx, list[0].ID); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "snapshots")
	snapshot, err := instance.CreateSnapshot(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DiscardMCPDraft(ctx, list[1].ID); err != nil {
		t.Fatal(err)
	}
	if err := instance.RestoreSnapshot(dir, filepath.Base(snapshot)); err != nil {
		t.Fatal(err)
	}
	s, err = NewService(instance)
	if err != nil {
		t.Fatal(err)
	}
	for _, conn := range []string{"connection-a", "connection-b"} {
		if err := s.SubmitMCPDraft(ctx, conn, saveTestID, req); err != nil {
			t.Fatal(err)
		}
	}
	changed := req
	changed.Amount++
	if err := s.SubmitMCPDraft(ctx, "connection-a", saveTestID, changed); !errors.Is(err, ErrMCPDraftConflict) {
		t.Fatalf("changed retry after discarded snapshot: %v", err)
	}
	pending, err := s.ListMCPDrafts(ctx)
	if err != nil || len(pending) != 1 || pending[0].ID != list[1].ID {
		t.Fatalf("pending draft or discard receipt lost across restore: %v, %v", pending, err)
	}
	txs, err := s.GetTransactions("", "")
	if err != nil || len(txs) != 0 {
		t.Fatalf("replay/discard affected ledger: %v, %v", txs, err)
	}
}

func TestMCPDraftRequestIDsAreIsolatedFromOrdinarySaves(t *testing.T) {
	_, s := openCoreTestService(t, "ordinary-save-id")
	ctx := t.Context()
	req := saveTestRequest()
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatal(err)
	}
	if _, err := s.TransactionSaveStatus(saveTestID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("draft appeared as an ordinary save receipt: %v", err)
	}
	ordinary := req
	ordinary.Amount++
	if _, err := s.AcceptTransactionSave(saveTestID, 0, ordinary); err != nil {
		t.Fatalf("draft receipt conflicted with an ordinary save: %v", err)
	}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatalf("ordinary save overwrote the draft receipt: %v", err)
	}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, ordinary); !errors.Is(err, ErrMCPDraftConflict) {
		t.Fatalf("ordinary save changed the draft idempotency result: %v", err)
	}
}

func TestMCPDraftStoredImagesAreImmutableAndCheckedOnRead(t *testing.T) {
	instance, s := openCoreTestService(t, "image-integrity")
	ctx := t.Context()
	req := saveTestRequest()
	req.Images = []models.TransactionImageRequest{imageRequest("original.png", "image/png", encodePNG(t))}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatal(err)
	}
	drafts, err := s.ListMCPDrafts(ctx)
	if err != nil || len(drafts) != 1 {
		t.Fatalf("list drafts: %v, %v", drafts, err)
	}
	id := drafts[0].ID
	var pngData bytes.Buffer
	replacement := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	replacement.Set(0, 0, color.NRGBA{R: 255, A: 255})
	if err := png.Encode(&pngData, replacement); err != nil {
		t.Fatal(err)
	}
	modified := imageRequest(req.Images[0].Filename, "image/png", pngData.Bytes())
	images, err := json.Marshal([]models.TransactionImageRequest{modified})
	if err != nil {
		t.Fatal(err)
	}
	db := instance.DB()
	update := "UPDATE mcp_pending_drafts SET images = ? WHERE id = ?"
	if _, err := db.Exec(update, images, id); err == nil || !strings.Contains(err.Error(), "pending MCP drafts are immutable") {
		t.Fatalf("pending image update was not blocked by the trigger: %v", err)
	}
	// Simulate stored corruption that still satisfies the size, MIME, and
	// base64 checks. Approval must reject it before any ledger mutation.
	if _, err := db.Exec("DROP TRIGGER trg_mcp_pending_drafts_immutable_update"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(update, images, id); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetMCPDraft(ctx, id); !errors.Is(err, ErrMCPDraftInvalid) {
		t.Fatalf("corrupted image returned for review: %v", err)
	}
	if err := s.ApproveMCPDraft(ctx, id, nil); !errors.Is(err, ErrMCPDraftInvalid) {
		t.Fatalf("corrupted image approved: %v", err)
	}
	if txs, err := s.GetTransactions("", ""); err != nil || len(txs) != 0 {
		t.Fatalf("corruption affected ledger: %v, %v", txs, err)
	}
	if err := s.DiscardMCPDraft(ctx, id); err != nil {
		t.Fatalf("failed approval consumed the corrupt draft: %v", err)
	}
}

func TestMCPDraftPromotionFailureDoesNotConsumeDraft(t *testing.T) {
	instance, s := openCoreTestService(t, "promotion-rollback")
	ctx := t.Context()
	req := saveTestRequest()
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListMCPDrafts(ctx)
	if err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	// Fail the ordinary balance update *after* draft removal and ledger insert.
	if _, err := instance.DB().Exec(`CREATE TRIGGER fail_balance BEFORE UPDATE OF balance ON transactions
		BEGIN SELECT RAISE(ABORT, 'forced balance update failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.ApproveMCPDraft(ctx, list[0].ID, nil); err == nil {
		t.Fatal("approval ignored ledger failure")
	}
	txs, err := s.GetTransactions("", "")
	if err != nil || len(txs) != 0 {
		t.Fatalf("partial transaction: %v, %v", txs, err)
	}
	if _, err := s.GetMCPDraft(ctx, list[0].ID); err != nil {
		t.Fatalf("failed promotion consumed the draft: %v", err)
	}
	if _, err := instance.DB().Exec(`DROP TRIGGER fail_balance`); err != nil {
		t.Fatal(err)
	}
	if err := s.ApproveMCPDraft(ctx, list[0].ID, nil); err != nil {
		t.Fatal(err)
	}
}

func TestMCPDraftInputAndInboxBounds(t *testing.T) {
	_, s := openCoreTestService(t, "inbox-bounds")
	ctx := t.Context()
	req := saveTestRequest()
	for _, change := range []func(*models.TransactionRequest){
		func(r *models.TransactionRequest) { r.Tags = []int64{1} },
		func(r *models.TransactionRequest) { r.NewTagPaths = []string{"tag"} },
		func(r *models.TransactionRequest) { r.LinkAddIDs = []int64{1} },
		func(r *models.TransactionRequest) { r.LinkRemoveIDs = []int64{1} },
		func(r *models.TransactionRequest) { r.DeleteImageIDs = []int64{1} },
		func(r *models.TransactionRequest) { r.Account = " " },
		func(r *models.TransactionRequest) { r.Date = "2026-02-30" },
		func(r *models.TransactionRequest) { r.Time = "05:89" },
		func(r *models.TransactionRequest) { r.Amount = -1 },
		func(r *models.TransactionRequest) { r.Item = strings.Repeat("x", 513) },
		func(r *models.TransactionRequest) { r.Memo = "\x00" },
		func(r *models.TransactionRequest) { r.Type = "transfer" },
		func(r *models.TransactionRequest) { r.Images = make([]models.TransactionImageRequest, 4) },
		func(r *models.TransactionRequest) {
			r.Images = []models.TransactionImageRequest{imageRequest("bad.gif", "image/gif", []byte("GIF89a"))}
		},
		func(r *models.TransactionRequest) {
			r.Images = []models.TransactionImageRequest{{Filename: "x.png", MimeType: "image/png", Data: "https://host.test/x.png"}}
		},
	} {
		bad := req
		change(&bad)
		if err := s.SubmitMCPDraft(ctx, "conn", saveTestID, bad); !errors.Is(err, ErrMCPDraftInvalid) {
			t.Fatalf("unexpected result for %#v: %v", bad, err)
		}
	}
	for i := range maxPendingMCPDrafts {
		id := fmt.Sprintf("d0f8b1fa-ace2-4001-8800-%012x", i+1)
		if err := s.SubmitMCPDraft(ctx, "conn", id, req); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SubmitMCPDraft(ctx, "conn", saveTestID, req); !errors.Is(err, ErrMCPDraftFull) {
		t.Fatalf("full inbox: %v", err)
	}
	if err := s.SubmitMCPDraft(ctx, "conn", "d0f8b1fa-ace2-4001-8800-000000000001", req); err != nil {
		t.Fatalf("matching retry consumed a slot: %v", err)
	}
	list, err := s.ListMCPDrafts(ctx)
	if err != nil || len(list) != maxPendingMCPDrafts {
		t.Fatalf("inbox count=%d, err=%v", len(list), err)
	}
	if err := s.DiscardMCPDraft(ctx, list[0].ID); err != nil {
		t.Fatal(err)
	}
	if err := s.SubmitMCPDraft(ctx, "conn", saveTestID, req); err != nil {
		t.Fatalf("rejected receipt not retryable: %v", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := s.SubmitMCPDraft(cancelled, "conn", saveTestID2, req); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled submit: %v", err)
	}
}

func TestMCPDraftInboxByteBudgetIsIndependentOfCount(t *testing.T) {
	instance, s := openCoreTestService(t, "inbox-bytes")
	ctx := t.Context()
	// Seed the quota accounting without repeatedly encoding large images.
	// Eleven drafts fill the byte budget while leaving many count slots.
	if _, err := instance.DB().Exec(`WITH RECURSIVE ids(n) AS (
		VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 11
	)
	INSERT INTO mcp_pending_drafts(id, metadata, images, image_count, payload_hash)
	SELECT printf('%026x', n), X'7B7D',
		zeroblob(CASE WHEN n = 11 THEN ? - 10 * 6291456 - 22 ELSE 6291456 END),
		3, zeroblob(32) FROM ids`, maxPendingMCPDraftBytes); err != nil {
		t.Fatal(err)
	}
	req := saveTestRequest()
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); !errors.Is(err, ErrMCPDraftFull) {
		t.Fatalf("byte budget not enforced below the count limit: %v", err)
	}
	if err := s.DiscardMCPDraft(ctx, fmt.Sprintf("%026x", 11)); err != nil {
		t.Fatal(err)
	}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatalf("discard did not free byte capacity for a retry: %v", err)
	}
}

func TestMCPDraftReplayRetentionKeepsLiveReceiptsAtCapacity(t *testing.T) {
	instance, s := openCoreTestService(t, "receipt-retention")
	ctx := t.Context()
	req := saveTestRequest()
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatal(err)
	}
	db := instance.DB()
	now := time.Now()
	if _, err := db.Exec(`WITH RECURSIVE ids(n) AS (
		VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ?
	)
	INSERT INTO mcp_draft_receipts(request_key, request_hash, accepted_at)
	SELECT CAST(printf('%032x', n) AS BLOB), zeroblob(32), ? FROM ids`,
		maxMCPDraftReceipts-1, now.Unix()); err != nil {
		t.Fatal(err)
	}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID2, req); !errors.Is(err, ErrMCPDraftFull) {
		t.Fatalf("live replay store should be full: %v", err)
	}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); err != nil {
		t.Fatalf("live retry at receipt capacity: %v", err)
	}
	if _, err := db.Exec(`UPDATE mcp_draft_receipts SET accepted_at = ?
		WHERE request_key = CAST(printf('%032x', 1) AS BLOB)`, now.Add(-mcpDraftReceiptLifetime).Unix()); err != nil {
		t.Fatal(err)
	}
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID2, req); err != nil {
		t.Fatalf("expired receipt did not free capacity: %v", err)
	}
	var receipts int
	if err := db.QueryRow("SELECT COUNT(*) FROM mcp_draft_receipts").Scan(&receipts); err != nil || receipts != maxMCPDraftReceipts {
		t.Fatalf("receipt count=%d, error=%v", receipts, err)
	}
	req.Amount++
	if err := s.SubmitMCPDraft(ctx, "connection", saveTestID, req); !errors.Is(err, ErrMCPDraftConflict) {
		t.Fatalf("prune evicted a live receipt: %v", err)
	}
}
