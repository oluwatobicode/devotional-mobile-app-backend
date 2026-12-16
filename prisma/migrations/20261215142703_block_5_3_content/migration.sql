-- AlterTable
ALTER TABLE "Challenge" ADD COLUMN     "editedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ReadingPlan" ADD COLUMN     "editedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Sermon" ADD COLUMN     "preacherSource" "TopicSource" NOT NULL DEFAULT 'AUTO',
ADD COLUMN     "seriesSource" "TopicSource" NOT NULL DEFAULT 'AUTO';
