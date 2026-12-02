-- AlterTable
ALTER TABLE "carts" ADD COLUMN     "summary_total_cents" INTEGER;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "manager_notified_at" TIMESTAMP(3),
ADD COLUMN     "paid_notified_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "message_events" ADD COLUMN     "claimed_at" TIMESTAMP(3),
ADD COLUMN     "next_attempt_at" TIMESTAMP(3),
ADD COLUMN     "reply" TEXT;


-- Pedidos já pagos antes desta versão não devem ser notificados de novo.
UPDATE "orders" SET "paid_notified_at" = "paid_at", "manager_notified_at" = "paid_at" WHERE "paid_at" IS NOT NULL;
