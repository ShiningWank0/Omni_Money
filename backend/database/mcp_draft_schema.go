package database

// The pending inbox is separate from both the ledger and the automatic save
// worker. Metadata can be read without loading receipt images into memory.
const mcpDraftsTableSQL = `CREATE TABLE mcp_pending_drafts (
	id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 26 AND 128),
	metadata BLOB NOT NULL CHECK(typeof(metadata) = 'blob' AND length(metadata) BETWEEN 2 AND 32768),
	images BLOB CHECK(images IS NULL OR (typeof(images) = 'blob' AND length(images) BETWEEN 2 AND 33554432)),
	image_count INTEGER NOT NULL CHECK(image_count BETWEEN 0 AND 10),
	CHECK((image_count = 0) = (images IS NULL))
)`

// Keep only fixed-size digests after a review. A late retry must not recreate
// a discarded or already approved draft; neither payload nor decision is
// needed to return the original submission acknowledgement.
const mcpDraftReceiptsTableSQL = `CREATE TABLE mcp_draft_receipts (
	request_key BLOB PRIMARY KEY NOT NULL CHECK(typeof(request_key) = 'blob' AND length(request_key) = 32),
	request_hash BLOB NOT NULL CHECK(typeof(request_hash) = 'blob' AND length(request_hash) = 32)
) WITHOUT ROWID`
