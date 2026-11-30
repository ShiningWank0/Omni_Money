package database

import "context"

// The pending inbox is separate from both the ledger and the automatic save
// worker. Metadata can be read without loading receipt images into memory.
const mcpDraftsTableSQL = `CREATE TABLE mcp_pending_drafts (
	id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 26 AND 128),
	metadata BLOB NOT NULL CHECK(typeof(metadata) = 'blob' AND length(metadata) BETWEEN 2 AND 32768),
	images BLOB CHECK(images IS NULL OR (typeof(images) = 'blob' AND length(images) BETWEEN 2 AND 6291456)),
	image_count INTEGER NOT NULL CHECK(image_count BETWEEN 0 AND 3),
	payload_hash BLOB NOT NULL CHECK(typeof(payload_hash) = 'blob' AND length(payload_hash) = 32),
	CHECK((image_count = 0) = (images IS NULL))
)`

const mcpDraftImmutableSQL = `CREATE TRIGGER trg_mcp_pending_drafts_immutable_update
	BEFORE UPDATE ON mcp_pending_drafts
	BEGIN SELECT RAISE(ABORT, 'pending MCP drafts are immutable'); END`

// A retry from a live connection must not recreate a reviewed draft.
// Retain only fixed-size digests and a timestamp for pruning, never the
// submitted payload or the owner's decision.
const mcpDraftReceiptsTableSQL = `CREATE TABLE mcp_draft_receipts (
	request_key BLOB PRIMARY KEY NOT NULL CHECK(typeof(request_key) = 'blob' AND length(request_key) = 32),
	request_hash BLOB NOT NULL CHECK(typeof(request_hash) = 'blob' AND length(request_hash) = 32),
	accepted_at INTEGER NOT NULL CHECK(typeof(accepted_at) = 'integer' AND accepted_at > 0)
) WITHOUT ROWID`

const mcpDraftReceiptExpiryIndexSQL = `CREATE INDEX idx_mcp_draft_receipts_accepted_at ON mcp_draft_receipts(accepted_at)`

func validateMCPDraftSchemaObjects(ctx context.Context, target schemaQueryer) error {
	for name, want := range map[string]string{
		"idx_mcp_draft_receipts_accepted_at":      mcpDraftReceiptExpiryIndexSQL,
		"trg_mcp_pending_drafts_immutable_update": mcpDraftImmutableSQL,
	} {
		var definition string
		if err := target.QueryRowContext(ctx, "SELECT sql FROM sqlite_master WHERE name = ?", name).Scan(&definition); err != nil {
			return markSchemaNoRows(err)
		}
		if canonicalDDL(definition) != canonicalDDL(want) {
			return schemaMismatchf("%s definition is not the current allowlisted DDL", name)
		}
	}
	return nil
}
