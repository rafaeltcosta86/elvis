-- CreateTable
CREATE TABLE "EmailWatch" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "label" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "keywords" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "last_checked_at" TIMESTAMP(3),
    "last_alert_at" TIMESTAMP(3),

    CONSTRAINT "EmailWatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EmailWatch_active_idx" ON "EmailWatch"("active");
