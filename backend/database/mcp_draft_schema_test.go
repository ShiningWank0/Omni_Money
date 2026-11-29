package database

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func dropV7DraftTables(t *testing.T, db *sql.DB) {
	t.Helper()
	if _, err := db.Exec(`DROP TABLE mcp_pending_drafts; DROP TABLE mcp_draft_receipts`); err != nil {
		t.Fatal(err)
	}
}

func TestVersionSixSnapshotMigratesMCPDraftStore(t *testing.T) {
	for _, name := range []string{"plain", "encrypted"} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "vault.db")
			var instance *Instance
			var err error
			if name == "encrypted" {
				instance, err = OpenEncryptedInstance(path, databaseTestKey(0x6d))
				if shouldSkipSQLCipherTest(err) {
					t.Skipf("SQLCipher integration build is not active: %v", err)
				}
			} else {
				instance, err = OpenPlainInstance(path)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer instance.Close()
			testVersionSixSnapshotMigratesMCPDraftStore(t, instance)
		})
	}
}

func testVersionSixSnapshotMigratesMCPDraftStore(t *testing.T, instance *Instance) {
	t.Helper()
	db := instance.DB()
	dropV7DraftTables(t, db)
	if _, err := db.Exec(`PRAGMA user_version = 6;
		INSERT INTO transaction_save_requests(request_id, target_id, request_hash, payload, state, created_at)
		VALUES('d0f8b1fa-ace2-4001-8800-789fe2e1cacf', 0, zeroblob(32), X'7B7D', 'pending', '2026-11-01')`); err != nil {
		t.Fatal(err)
	}
	if err := validateLedgerSchema(db, true); err == nil {
		t.Fatal("v6 schema passed validation as a migrated v7 database")
	}
	dir := filepath.Join(t.TempDir(), "snapshots")
	path, err := instance.CreateSnapshot(dir)
	if err != nil {
		t.Fatal(err)
	}
	names, err := instance.ListSnapshots(dir)
	if err != nil || len(names) != 1 || names[0] != filepath.Base(path) {
		t.Fatalf("v6 snapshot listing = %v, %v", names, err)
	}
	if err := instance.RestoreSnapshot(dir, names[0]); err != nil {
		t.Fatal(err)
	}
	db = instance.DB()
	var version, pendingDrafts, receipts, ordinarySaves int
	if err := db.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version),
		(SELECT COUNT(*) FROM mcp_pending_drafts), (SELECT COUNT(*) FROM mcp_draft_receipts),
		(SELECT COUNT(*) FROM transaction_save_requests WHERE state = 'pending' AND payload = X'7B7D')`).
		Scan(&version, &pendingDrafts, &receipts, &ordinarySaves); err != nil {
		t.Fatal(err)
	}
	if version != ledgerSchemaVersion || pendingDrafts != 0 || receipts != 0 || ordinarySaves != 1 {
		t.Fatalf("restored version/drafts/receipts/saves = %d/%d/%d/%d", version, pendingDrafts, receipts, ordinarySaves)
	}
}

func TestMCPDraftSchemaRejectsForgedTablesAndDowngrade(t *testing.T) {
	instance, err := OpenPlainInstance(filepath.Join(t.TempDir(), "vault.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer instance.Close()
	db := instance.DB()
	// A v6 snapshot must not claim new objects, even ones with correct DDL.
	if _, err := db.Exec("PRAGMA user_version = 6"); err != nil {
		t.Fatal(err)
	}
	if err := createTablesOn(db); err == nil {
		t.Fatal("downgraded database with non-v6 tables was accepted")
	}
	if _, err := db.Exec(`PRAGMA user_version = 7;
		DROP TRIGGER trg_mcp_pending_drafts_immutable_update;
		CREATE TRIGGER trg_mcp_pending_drafts_immutable_update BEFORE UPDATE ON mcp_pending_drafts
			BEGIN SELECT 1; END`); err != nil {
		t.Fatal(err)
	}
	if err := createTablesOn(db); err == nil {
		t.Fatal("lookalike draft immutability trigger was accepted")
	}
	if _, err := db.Exec("DROP TRIGGER trg_mcp_pending_drafts_immutable_update; " + mcpDraftImmutableSQL); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`
		DROP TABLE mcp_draft_receipts;
		CREATE TABLE mcp_draft_receipts(request_key BLOB, request_hash BLOB, accepted_at INTEGER); ` + mcpDraftReceiptExpiryIndexSQL); err != nil {
		t.Fatal(err)
	}
	if err := createTablesOn(db); err == nil {
		t.Fatal("weakened replay schema was accepted")
	}
}
