package core

import (
	"testing"

	"omni_money/backend/models"
)

func TestDuplicateReviewKeepsOnlySelectedPairs(t *testing.T) {
	_, service := openCoreTestService(t, "duplicate-review")
	ctx := t.Context()
	request := saveTestRequest()
	request.Time = "10:42"
	add := func(req models.TransactionRequest) *models.TransactionResponse {
		t.Helper()
		row, err := service.AddTransaction(req)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	scan := func(includeDrafts bool) []models.DuplicateReviewGroup {
		t.Helper()
		groups, err := service.DuplicateReviewGroups(ctx, includeDrafts)
		if err != nil {
			t.Fatal(err)
		}
		return groups
	}
	first := add(request)
	withImage := request
	withImage.Images = []models.TransactionImageRequest{imageRequest("receipt.png", "image/png", encodePNG(t))}
	tag, err := service.CreateTag("groceries", nil)
	if err != nil {
		t.Fatal(err)
	}
	tagged := withImage
	tagged.Tags = []int64{tag.ID}
	second := add(tagged)
	different := request
	different.Time = "10:42:30"
	add(different)
	groups := scan(false)
	if len(groups) != 1 || len(groups[0].Candidates) != 2 {
		t.Fatalf("match must ignore images and tags and compare the exact time: %+v", groups)
	}
	rows := groups[0].Candidates
	pair := duplicatePairKey(rows[0].Key, rows[1].Key)
	if err := service.SaveDuplicateReviewExemptions(ctx, []string{pair}); err != nil {
		t.Fatal(err)
	}
	if got := scan(false); len(got) != 0 {
		t.Fatalf("confirmed pair was detected again: %+v", got)
	}
	request.Tags = []int64{tag.ID}
	if _, err := service.UpdateTransaction(first.ID, request); err != nil {
		t.Fatal(err)
	}
	if got := scan(false); len(got) != 0 {
		t.Fatalf("editing only tags invalidated the pair exemption: %+v", got)
	}
	if err := service.SubmitMCPDraft(ctx, "duplicate-review-connection", saveTestID, withImage); err != nil {
		t.Fatal(err)
	}
	if got := scan(false); len(got) != 0 {
		t.Fatalf("MCP OFF includes a draft: %+v", got)
	}
	groups = scan(true)
	if len(groups) != 1 || len(groups[0].Candidates) != 3 {
		t.Fatalf("new draft must be compared with both retained rows: %+v", groups)
	}
	draft := groups[0].Candidates[2].Draft
	if draft == nil || draft.ImageCount != 1 || len(draft.Transaction.Images) != 0 {
		t.Fatalf("expected draft metadata only: %+v", draft)
	}
	if err := service.DiscardMCPDraft(ctx, draft.ID); err != nil {
		t.Fatal(err)
	}
	if got := scan(true); len(got) != 0 {
		t.Fatalf("discarding the draft changed the decision on the other pairs: %+v", got)
	}
	ledger, err := service.GetTransactions("", "")
	if err != nil || len(ledger) != 3 {
		t.Fatalf("expected untouched ledger rows: %+v %v", ledger, err)
	}
	if len(ledger[1].Images) != 0 || first.ID == second.ID {
		t.Fatal("expected distinct ledger rows with images loaded separately")
	}
}

func TestDuplicateReviewAfterLedgerDeletionLeavesTheOtherTransaction(t *testing.T) {
	_, service := openCoreTestService(t, "duplicate-delete")
	request := saveTestRequest()
	deleted, err := service.AddTransaction(request)
	if err != nil {
		t.Fatal(err)
	}
	kept, err := service.AddTransaction(request)
	if err != nil {
		t.Fatal(err)
	}
	groups, err := service.DuplicateReviewGroups(t.Context(), false)
	if err != nil || len(groups) != 1 || len(groups[0].Candidates) != 2 {
		t.Fatalf("expected one duplicate pair: %+v %v", groups, err)
	}

	if err := service.DeleteTransaction(deleted.ID); err != nil {
		t.Fatal(err)
	}
	rows, err := service.GetTransactions("", "")
	if err != nil || len(rows) != 1 || rows[0].ID != kept.ID || rows[0].Item != kept.Item || rows[0].Amount != kept.Amount {
		t.Fatalf("expected only the untouched transaction: %+v %v", rows, err)
	}
	groups, err = service.DuplicateReviewGroups(t.Context(), false)
	if err != nil || len(groups) != 0 {
		t.Fatalf("a fresh scan must omit the now-single transaction: %+v %v", groups, err)
	}
}
