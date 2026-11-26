-- CreateEnum
CREATE TYPE "IframeType" AS ENUM ('POWER_BI', 'APLICACAO');

-- AlterTable
ALTER TABLE "iframes" ADD COLUMN     "type" "IframeType" NOT NULL DEFAULT 'POWER_BI';
