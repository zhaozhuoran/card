ALTER TABLE insight_days ADD COLUMN receipts TEXT CHECK(receipts IS NULL OR json_valid(receipts));
