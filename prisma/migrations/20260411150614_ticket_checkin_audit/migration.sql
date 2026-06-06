-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN "checkedInAt" DATETIME;
ALTER TABLE "Ticket" ADD COLUMN "checkedInBy" TEXT;

-- CreateIndex
CREATE INDEX "Ticket_checkedIn_idx" ON "Ticket"("checkedIn");
