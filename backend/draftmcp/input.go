// Package draftmcp exposes the single write-only draft submission tool.
package draftmcp

import (
	"bytes"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"omni_money/backend/models"
	"omni_money/backend/validation"
)

const (
	ToolName        = "submit_transaction_draft"
	MaxMessageBytes = 10 << 20
)

//go:embed schema.json
var inputSchema json.RawMessage

var errInput = errors.New("Invalid draft arguments. Check the tool schema.")

// strictObject decodes only exact, unique, non-null members. In particular,
// encoding/json's case-insensitive field matching and last-key-wins rules
// must not turn an ambiguous tool call into a write.
func strictObject(raw []byte, fields map[string]any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	open, err := dec.Token()
	if err != nil || open != json.Delim('{') {
		return errInput
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return errInput
		}
		name, ok := key.(string)
		dst, allowed := fields[name]
		if !ok || !allowed {
			return errInput
		}
		delete(fields, name)
		// Decoding through a pointer explicitly distinguishes JSON null.
		if err := dec.Decode(&dst); err != nil || dst == nil {
			return errInput
		}
	}
	if _, err := dec.Token(); err != nil {
		return errInput
	}
	if _, err := dec.Token(); err != io.EOF {
		return errInput
	}
	return nil
}

type imageList []models.TransactionImageRequest

func (list *imageList) UnmarshalJSON(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	open, err := dec.Token()
	if err != nil || open != json.Delim('[') {
		return errInput
	}
	totalBytes := 0
	for dec.More() {
		var obj json.RawMessage
		var img models.TransactionImageRequest
		if len(*list) >= models.MaxMCPDraftImages || dec.Decode(&obj) != nil ||
			strictObject(obj, map[string]any{"filename": &img.Filename, "data": &img.Data, "mime_type": &img.MimeType}) != nil {
			return errInput
		}
		if img.Filename == "" || len(img.Filename) > 255 || strings.ContainsAny(img.Filename, "/\\:") ||
			validation.ValidateLedgerText("filename", img.Filename, 255, true) != nil || strings.ContainsAny(img.Filename, "\r\n\t") {
			return errInput
		}
		mime := imageTypes[strings.ToLower(path.Ext(img.Filename))]
		if mime == "" || (img.MimeType != "" && img.MimeType != mime) {
			return errInput
		}
		if img.Data == "" || len(img.Data) > base64.StdEncoding.EncodedLen(models.MaxMCPDraftImageBytes) || strings.ContainsAny(img.Data, "\r\n") {
			return errInput
		}
		data, err := base64.StdEncoding.Strict().DecodeString(img.Data)
		totalBytes += len(data)
		if err != nil || len(data) > models.MaxMCPDraftImageBytes || totalBytes > models.MaxMCPDraftTotalImageBytes {
			return errInput
		}
		// Image parsing/decoding belongs to the isolated image pipeline.
		*list = append(*list, img)
	}
	_, err = dec.Token()
	return err
}

var imageTypes = map[string]string{
	".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".png": "image/png",
}

func decodeDraft(raw json.RawMessage) (string, models.TransactionRequest, error) {
	var id string
	var tx models.TransactionRequest
	var images imageList
	fields := map[string]any{
		"request_id": &id, "account": &tx.Account, "date": &tx.Date, "time": &tx.Time,
		"item": &tx.Item, "type": &tx.Type, "amount": &tx.Amount, "memo": &tx.Memo, "images": &images,
	}
	if len(raw) > MaxMessageBytes || !utf8.Valid(raw) || strictObject(raw, fields) != nil {
		return "", tx, errInput
	}
	parsed, err := uuid.Parse(id)
	if len(id) != 36 || err != nil || parsed == uuid.Nil {
		return "", tx, errInput
	}
	if _, err := time.Parse("2006-01-02", tx.Date); err != nil {
		return "", tx, errInput
	}
	if tx.Time != "" {
		if _, err := time.Parse("15:04", tx.Time); err != nil || len(tx.Time) != 5 {
			return "", tx, errInput
		}
	}
	if strings.TrimSpace(tx.Account) == "" || strings.TrimSpace(tx.Item) == "" ||
		validation.ValidateLedgerText("account", tx.Account, validation.MaxAccountBytes, true) != nil ||
		validation.ValidateLedgerText("item", tx.Item, validation.MaxItemBytes, true) != nil ||
		validation.ValidateLedgerText("memo", tx.Memo, validation.MaxMemoBytes, false) != nil ||
		(tx.Type != "income" && tx.Type != "expense") || validation.ValidateTransactionAmount(tx.Amount) != nil {
		return "", tx, errInput
	}
	tx.Images = images
	return parsed.String(), tx, nil
}
