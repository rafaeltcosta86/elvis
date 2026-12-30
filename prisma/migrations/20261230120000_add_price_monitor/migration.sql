-- AlterTable
ALTER TABLE "LlmUsage" ADD COLUMN "web_search_requests" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "LlmUsage" ADD COLUMN "web_fetch_requests" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PriceWatchItem" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "name" TEXT NOT NULL,
    "target_brl" DECIMAL(12,2) NOT NULL,
    "notes" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "last_checked_at" TIMESTAMP(3),
    "last_best_price_brl" DECIMAL(12,2),
    "last_best_store" TEXT,
    "last_best_url" TEXT,
    "last_alert_at" TIMESTAMP(3),
    "last_alert_price_brl" DECIMAL(12,2),

    CONSTRAINT "PriceWatchItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PriceWatchItem_active_idx" ON "PriceWatchItem"("active");
