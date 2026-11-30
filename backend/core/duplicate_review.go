package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"omni_money/backend/models"
)

const duplicateKeepPrefix = "review_duplicate_keep:"
const DuplicateReviewBatchLimit = 512

var ErrInvalidDuplicateReview = errors.New("重複の確認結果が無効です")

// DuplicateReviewGroups is invoked only by the owner's review UI. Submission
// and its receipt must remain independent of the contents of the ledger.
func (s *Service) DuplicateReviewGroups(ctx context.Context, includeDrafts bool) ([]models.DuplicateReviewGroup, error) {
	transactions, err := s.GetTransactions("", "")
	if err != nil {
		return nil, err
	}
	groups := make(map[string][]models.DuplicateReviewCandidate)
	var order []string
	add := func(key string, row models.DuplicateReviewCandidate) {
		if _, seen := groups[key]; !seen {
			order = append(order, key)
		}
		groups[key] = append(groups[key], row)
	}
	for i := range transactions {
		row := &transactions[i]
		tags := make([]int64, 0, len(row.Tags))
		for _, tag := range row.Tags {
			tags = append(tags, tag.ID)
		}
		slices.Sort(tags)
		date, clock, _ := strings.Cut(row.Date, " ")
		key := duplicateContentKey(row.Account, date, clock, row.Item, row.Type, row.AmountExact, row.Memo, tags)
		add(key, models.DuplicateReviewCandidate{Key: duplicateToken(key, "transaction", strconv.FormatInt(row.ID, 10)), Transaction: row})
	}
	if includeDrafts {
		drafts, err := s.ListMCPDrafts(ctx)
		if err != nil {
			return nil, err
		}
		for i := range drafts {
			row := &drafts[i]
			t := row.Transaction
			key := duplicateContentKey(t.Account, t.Date, t.Time, t.Item, t.Type, strconv.FormatInt(t.Amount, 10), t.Memo, []int64{})
			add(key, models.DuplicateReviewCandidate{Key: duplicateToken(key, "draft", row.ID), Draft: row})
		}
	}
	kept, err := s.duplicateReviewExemptions(ctx)
	if err != nil {
		return nil, err
	}
	result := make([]models.DuplicateReviewGroup, 0)
	for _, key := range order {
		rows := groups[key]
		if len(rows) < 2 {
			continue
		}
		pending := make([]models.DuplicateReviewCandidate, 0, len(rows))
		for i, row := range rows {
			for j, other := range rows {
				if i != j && !kept[duplicatePairKey(row.Key, other.Key)] {
					pending = append(pending, row)
					break
				}
			}
		}
		if len(pending) > 1 {
			result = append(result, models.DuplicateReviewGroup{Key: key, Candidates: pending})
		}
	}
	return result, nil
}

func duplicateContentKey(account, date, clock, item, kind, amount, memo string, tags []int64) string {
	if clock == "" {
		clock = "00:00:00"
	} else if len(clock) == len("15:04") {
		clock += ":00"
	}
	// Strings and integer slices have no JSON marshaling failure modes.
	raw, _ := json.Marshal([]any{account, date, clock, item, kind, amount, memo, tags})
	return duplicateToken(string(raw))
}

func duplicateToken(parts ...string) string {
	digest := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(digest[:])
}

func duplicatePairKey(a, b string) string {
	if a > b {
		a, b = b, a
	}
	return a + ":" + b
}

func (s *Service) duplicateReviewExemptions(ctx context.Context) (map[string]bool, error) {
	db, err := s.database()
	if err != nil {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, "SELECT key FROM settings WHERE key >= ? AND key < ?", duplicateKeepPrefix, duplicateKeepPrefix+"g")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	kept := make(map[string]bool)
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, err
		}
		kept[strings.TrimPrefix(key, duplicateKeepPrefix)] = true
	}
	return kept, rows.Err()
}

// SaveDuplicateReviewExemptions records pair decisions in the user's vault.
// It never mutates, promotes or deletes a transaction.
func (s *Service) SaveDuplicateReviewExemptions(ctx context.Context, pairs []string) error {
	if len(pairs) == 0 || len(pairs) > DuplicateReviewBatchLimit {
		return ErrInvalidDuplicateReview
	}
	for _, pair := range pairs {
		a, b, ok := strings.Cut(pair, ":")
		if !ok || a >= b || !validDuplicateToken(a) || !validDuplicateToken(b) {
			return ErrInvalidDuplicateReview
		}
	}
	db, err := s.database()
	if err != nil {
		return err
	}
	tx, err := beginLedgerWrite(ctx, db)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, pair := range pairs {
		if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO settings (key, value) VALUES (?, '1')", duplicateKeepPrefix+pair); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.autoSnapshot()
	return nil
}

func validDuplicateToken(token string) bool {
	return len(token) == 64 && strings.IndexFunc(token, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) < 0
}
