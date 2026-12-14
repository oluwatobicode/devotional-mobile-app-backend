-- CreateEnum
CREATE TYPE "Track" AS ENUM ('BIBLE', 'PRAYER', 'SERMONS');

-- CreateEnum
CREATE TYPE "QuietTime" AS ENUM ('MORNING', 'AFTERNOON', 'EVENING');

-- CreateEnum
CREATE TYPE "AuthProvider" AS ENUM ('GOOGLE', 'APPLE');

-- CreateEnum
CREATE TYPE "EmailTokenType" AS ENUM ('VERIFY_EMAIL', 'RESET_PASSWORD');

-- CreateEnum
CREATE TYPE "Platform" AS ENUM ('IOS', 'ANDROID');

-- CreateEnum
CREATE TYPE "HighlightColor" AS ENUM ('TINT_PRAYER', 'TINT_GREEN', 'TINT_BIBLE', 'TINT_SERMON');

-- CreateEnum
CREATE TYPE "SermonTopic" AS ENUM ('FAITH', 'PRAYER', 'PURPOSE', 'FAMILY', 'FINANCE', 'PURITY');

-- CreateEnum
CREATE TYPE "TopicSource" AS ENUM ('AUTO', 'ADMIN');

-- CreateEnum
CREATE TYPE "CircleType" AS ENUM ('FAMILY', 'GROUP', 'PARTNER');

-- CreateEnum
CREATE TYPE "CircleRole" AS ENUM ('DOER', 'SUPPORTER');

-- CreateEnum
CREATE TYPE "CircleBadge" AS ENUM ('OWNER', 'ADMIN');

-- CreateEnum
CREATE TYPE "ChallengeKind" AS ENUM ('PRAYER', 'READING');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "VerseFeedbackKind" AS ENUM ('SPOKE_TO_ME', 'SAVED', 'SHARED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "WordSource" AS ENUM ('PERSONAL', 'SHARED_LIST');

-- CreateEnum
CREATE TYPE "VerseStatus" AS ENUM ('DRAFT', 'APPROVED', 'RETIRED');

-- CreateEnum
CREATE TYPE "StaffRole" AS ENUM ('SUPER_ADMIN', 'MODERATOR', 'CONTENT_EDITOR', 'SUPPORT');

-- CreateEnum
CREATE TYPE "EngagementSegment" AS ENUM ('NEW', 'ACTIVE', 'SLIPPING', 'INACTIVE', 'LAPSED');

-- CreateEnum
CREATE TYPE "OrgStatus" AS ENUM ('PENDING', 'ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "OrgAdminRole" AS ENUM ('OWNER', 'PASTOR', 'FOLLOW_UP');

-- CreateEnum
CREATE TYPE "MessageChannel" AS ENUM ('EMAIL', 'PUSH');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'SENDING', 'SENT', 'CANCELLED');

-- CreateEnum
CREATE TYPE "RecipientStatus" AS ENUM ('PENDING', 'SENT', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "ReportTarget" AS ENUM ('TESTIMONY', 'CIRCLE_REQUEST', 'CIRCLE', 'USER');

-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('OPEN', 'ACTIONED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('STAFF', 'ORG_ADMIN', 'SYSTEM');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerifiedAt" TIMESTAMP(3),
    "passwordHash" TEXT,
    "name" TEXT NOT NULL,
    "campus" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Lagos',
    "dekWrapped" BYTEA NOT NULL,
    "staffRole" "StaffRole",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthIdentity" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" "AuthProvider" NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "email" TEXT,
    "appleRefreshTokenEnc" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "EmailTokenType" NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PushToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" "Platform" NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PushToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Preferences" (
    "userId" TEXT NOT NULL,
    "tracks" "Track"[],
    "quietTime" "QuietTime" NOT NULL DEFAULT 'MORNING',
    "theme" TEXT NOT NULL DEFAULT 'system',
    "avatar" TEXT,
    "wardrobe" TEXT[],
    "prayerSettings" JSONB NOT NULL,
    "notifyDailyReminder" BOOLEAN NOT NULL DEFAULT true,
    "notifyStreakAlerts" BOOLEAN NOT NULL DEFAULT true,
    "notifyCircles" BOOLEAN NOT NULL DEFAULT true,
    "notifyChurch" BOOLEAN NOT NULL DEFAULT true,
    "askedNotifications" BOOLEAN NOT NULL DEFAULT false,
    "offeredWidget" BOOLEAN NOT NULL DEFAULT false,
    "personalWordOptIn" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "Preferences_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "DayTrack" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "localDate" DATE NOT NULL,
    "track" "Track" NOT NULL,
    "doneAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "DayTrack_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GraceDay" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "localDate" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "GraceDay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MilestoneSeen" (
    "userId" TEXT NOT NULL,
    "days" INTEGER NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "MilestoneSeen_pkey" PRIMARY KEY ("userId","days")
);

-- CreateTable
CREATE TABLE "ChapterRead" (
    "userId" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "chapter" INTEGER NOT NULL,
    "firstReadAt" TIMESTAMP(3) NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "ChapterRead_pkey" PRIMARY KEY ("userId","book","chapter")
);

-- CreateTable
CREATE TABLE "BiblePosition" (
    "userId" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "chapter" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "BiblePosition_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "Highlight" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "chapter" INTEGER NOT NULL,
    "verse" INTEGER NOT NULL,
    "color" "HighlightColor" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "Highlight_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Bookmark" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "chapter" INTEGER NOT NULL,
    "verse" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "Bookmark_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrayerPoint" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "textEnc" BYTEA NOT NULL,
    "themes" TEXT[],
    "testimonyEnc" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "answeredAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "PrayerPoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrayerPointVerse" (
    "id" TEXT NOT NULL,
    "pointId" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "chapter" INTEGER NOT NULL,
    "verse" INTEGER NOT NULL,
    "verseEnd" INTEGER,
    "suggested" BOOLEAN NOT NULL,

    CONSTRAINT "PrayerPointVerse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrayerSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "localDate" DATE NOT NULL,
    "minutes" INTEGER NOT NULL,
    "pointCount" INTEGER NOT NULL,
    "noteEnc" BYTEA,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "PrayerSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrayerSessionPoint" (
    "sessionId" TEXT NOT NULL,
    "pointId" TEXT NOT NULL,

    CONSTRAINT "PrayerSessionPoint_pkey" PRIMARY KEY ("sessionId","pointId")
);

-- CreateTable
CREATE TABLE "Sermon" (
    "id" TEXT NOT NULL,
    "orgId" TEXT,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "rawTitle" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "preacher" TEXT,
    "series" TEXT,
    "part" INTEGER,
    "topic" "SermonTopic",
    "topicSource" "TopicSource" NOT NULL DEFAULT 'AUTO',
    "durationSec" INTEGER NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "embeddable" BOOLEAN NOT NULL DEFAULT true,
    "removedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Sermon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SermonSyncRun" (
    "id" TEXT NOT NULL,
    "orgId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "added" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "removed" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "SermonSyncRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SermonProgress" (
    "userId" TEXT NOT NULL,
    "sermonId" TEXT NOT NULL,
    "watchedAt" TIMESTAMP(3),
    "positionSec" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "SermonProgress_pkey" PRIMARY KEY ("userId","sermonId")
);

-- CreateTable
CREATE TABLE "SermonNote" (
    "userId" TEXT NOT NULL,
    "sermonId" TEXT NOT NULL,
    "stoodOutEnc" BYTEA,
    "verses" TEXT[],
    "actionEnc" BYTEA,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "SermonNote_pkey" PRIMARY KEY ("userId","sermonId")
);

-- CreateTable
CREATE TABLE "ReadingPlan" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "days" JSONB NOT NULL,

    CONSTRAINT "ReadingPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanProgress" (
    "userId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "daysDone" INTEGER[],
    "active" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "PlanProgress_pkey" PRIMARY KEY ("userId","planId")
);

-- CreateTable
CREATE TABLE "InboxItem" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "href" TEXT NOT NULL,
    "icon" TEXT,
    "avatar" JSONB,
    "kind" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),
    "rev" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "InboxItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PushOutbox" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "inboxItemId" TEXT,
    "channelId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "batchKey" TEXT,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sendAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "PushOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Challenge" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "kind" "ChallengeKind" NOT NULL,
    "days" INTEGER NOT NULL,
    "rule" TEXT NOT NULL,
    "minutes" INTEGER,
    "featuredFrom" DATE,
    "featuredTo" DATE,

    CONSTRAINT "Challenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Circle" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "CircleType" NOT NULL,
    "maxMembers" INTEGER NOT NULL,
    "standInGapPerWeek" INTEGER NOT NULL DEFAULT 1,
    "challengeId" TEXT,
    "challengeStartOn" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    "closedByStaffId" TEXT,
    "closedReason" TEXT,

    CONSTRAINT "Circle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CircleInvite" (
    "code" TEXT NOT NULL,
    "circleId" TEXT NOT NULL,
    "expiresOn" DATE NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CircleInvite_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "CircleMember" (
    "id" TEXT NOT NULL,
    "circleId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "CircleRole" NOT NULL,
    "badge" "CircleBadge",
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leftAt" TIMESTAMP(3),
    "notifyFinishes" BOOLEAN NOT NULL DEFAULT true,
    "notifyNudges" BOOLEAN NOT NULL DEFAULT true,
    "notifyEvening" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "CircleMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Nudge" (
    "id" TEXT NOT NULL,
    "circleId" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "toUserId" TEXT NOT NULL,
    "localDate" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Nudge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GapCover" (
    "id" TEXT NOT NULL,
    "circleId" TEXT NOT NULL,
    "byUserId" TEXT NOT NULL,
    "forUserId" TEXT NOT NULL,
    "forLocalDate" DATE NOT NULL,
    "weekStart" DATE NOT NULL,
    "sessionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GapCover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Testimony" (
    "id" TEXT NOT NULL,
    "circleId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pointId" TEXT,
    "answered" BOOLEAN NOT NULL DEFAULT true,
    "textEnc" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Testimony_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TestimonyAmen" (
    "testimonyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TestimonyAmen_pkey" PRIMARY KEY ("testimonyId","userId")
);

-- CreateTable
CREATE TABLE "CircleRequest" (
    "id" TEXT NOT NULL,
    "circleId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pointId" TEXT,
    "textEnc" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "CircleRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RequestPrayer" (
    "requestId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "localDate" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RequestPrayer_pkey" PRIMARY KEY ("requestId","userId","localDate")
);

-- CreateTable
CREATE TABLE "Verse" (
    "id" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "chapter" INTEGER NOT NULL,
    "verse" INTEGER NOT NULL,
    "verseEnd" INTEGER,
    "text" TEXT NOT NULL,
    "thought" TEXT NOT NULL,
    "themes" TEXT[],
    "seasons" TEXT[],
    "status" "VerseStatus" NOT NULL DEFAULT 'DRAFT',
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Verse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserThemeScore" (
    "userId" TEXT NOT NULL,
    "theme" TEXT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserThemeScore_pkey" PRIMARY KEY ("userId","theme")
);

-- CreateTable
CREATE TABLE "WordOfTheDay" (
    "userId" TEXT NOT NULL,
    "localDate" DATE NOT NULL,
    "verseId" TEXT NOT NULL,
    "reason" TEXT,
    "source" "WordSource" NOT NULL,
    "signals" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WordOfTheDay_pkey" PRIMARY KEY ("userId","localDate")
);

-- CreateTable
CREATE TABLE "VerseFeedback" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "verseId" TEXT NOT NULL,
    "kind" "VerseFeedbackKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VerseFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserEngagement" (
    "userId" TEXT NOT NULL,
    "lastActiveOn" DATE,
    "segment" "EngagementSegment" NOT NULL,
    "streak" INTEGER NOT NULL DEFAULT 0,
    "activeDays30" INTEGER NOT NULL DEFAULT 0,
    "tracksUsed" "Track"[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserEngagement_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "Organization" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "joinCode" TEXT NOT NULL,
    "status" "OrgStatus" NOT NULL DEFAULT 'PENDING',
    "country" TEXT NOT NULL DEFAULT 'NG',
    "city" TEXT,
    "website" TEXT,
    "contactEmail" TEXT NOT NULL,
    "youtubePlaylistId" TEXT,
    "logoUrl" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgCampus" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "OrgCampus_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgAdmin" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "OrgAdminRole" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgAdmin_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgMember" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "campusId" TEXT,
    "consentedAt" TIMESTAMP(3) NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "messagesOptIn" BOOLEAN NOT NULL DEFAULT true,
    "joinedVia" TEXT NOT NULL,
    "leftAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgInvite" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "email" TEXT,
    "phone" TEXT,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgInvite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgChallenge" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "challengeId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "startsOn" DATE NOT NULL,
    "endsOn" DATE NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgChallengeMember" (
    "orgChallengeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgChallengeMember_pkey" PRIMARY KEY ("orgChallengeId","userId")
);

-- CreateTable
CREATE TABLE "Campaign" (
    "id" TEXT NOT NULL,
    "orgId" TEXT,
    "createdById" TEXT NOT NULL,
    "channel" "MessageChannel" NOT NULL,
    "subject" TEXT,
    "body" TEXT NOT NULL,
    "audience" JSONB NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "scheduledAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignRecipient" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "userId" TEXT,
    "status" "RecipientStatus" NOT NULL DEFAULT 'PENDING',
    "sentAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "CampaignRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Report" (
    "id" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "targetType" "ReportTarget" NOT NULL,
    "targetId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "note" TEXT,
    "status" "ReportStatus" NOT NULL DEFAULT 'OPEN',
    "handledById" TEXT,
    "handledAt" TIMESTAMP(3),
    "action" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Report_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorId" TEXT,
    "orgId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "meta" JSONB,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppSetting_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE INDEX "AuthIdentity_userId_idx" ON "AuthIdentity"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "AuthIdentity_provider_providerUserId_key" ON "AuthIdentity"("provider", "providerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "EmailToken_tokenHash_key" ON "EmailToken"("tokenHash");

-- CreateIndex
CREATE INDEX "EmailToken_userId_type_idx" ON "EmailToken"("userId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "PushToken_token_key" ON "PushToken"("token");

-- CreateIndex
CREATE INDEX "PushToken_userId_idx" ON "PushToken"("userId");

-- CreateIndex
CREATE INDEX "DayTrack_localDate_track_idx" ON "DayTrack"("localDate", "track");

-- CreateIndex
CREATE INDEX "DayTrack_userId_rev_idx" ON "DayTrack"("userId", "rev");

-- CreateIndex
CREATE UNIQUE INDEX "DayTrack_userId_localDate_track_key" ON "DayTrack"("userId", "localDate", "track");

-- CreateIndex
CREATE INDEX "GraceDay_userId_rev_idx" ON "GraceDay"("userId", "rev");

-- CreateIndex
CREATE UNIQUE INDEX "GraceDay_userId_localDate_key" ON "GraceDay"("userId", "localDate");

-- CreateIndex
CREATE INDEX "MilestoneSeen_userId_rev_idx" ON "MilestoneSeen"("userId", "rev");

-- CreateIndex
CREATE INDEX "ChapterRead_userId_rev_idx" ON "ChapterRead"("userId", "rev");

-- CreateIndex
CREATE INDEX "Highlight_userId_rev_idx" ON "Highlight"("userId", "rev");

-- CreateIndex
CREATE UNIQUE INDEX "Highlight_userId_book_chapter_verse_key" ON "Highlight"("userId", "book", "chapter", "verse");

-- CreateIndex
CREATE INDEX "Bookmark_userId_rev_idx" ON "Bookmark"("userId", "rev");

-- CreateIndex
CREATE UNIQUE INDEX "Bookmark_userId_book_chapter_verse_key" ON "Bookmark"("userId", "book", "chapter", "verse");

-- CreateIndex
CREATE INDEX "PrayerPoint_userId_rev_idx" ON "PrayerPoint"("userId", "rev");

-- CreateIndex
CREATE INDEX "PrayerPointVerse_pointId_idx" ON "PrayerPointVerse"("pointId");

-- CreateIndex
CREATE INDEX "PrayerSession_userId_localDate_idx" ON "PrayerSession"("userId", "localDate");

-- CreateIndex
CREATE INDEX "PrayerSession_userId_rev_idx" ON "PrayerSession"("userId", "rev");

-- CreateIndex
CREATE INDEX "Sermon_orgId_publishedAt_idx" ON "Sermon"("orgId", "publishedAt");

-- CreateIndex
CREATE INDEX "SermonProgress_userId_rev_idx" ON "SermonProgress"("userId", "rev");

-- CreateIndex
CREATE INDEX "SermonNote_userId_rev_idx" ON "SermonNote"("userId", "rev");

-- CreateIndex
CREATE INDEX "PlanProgress_userId_rev_idx" ON "PlanProgress"("userId", "rev");

-- CreateIndex
CREATE INDEX "InboxItem_userId_createdAt_idx" ON "InboxItem"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "InboxItem_userId_rev_idx" ON "InboxItem"("userId", "rev");

-- CreateIndex
CREATE INDEX "PushOutbox_status_sendAfter_idx" ON "PushOutbox"("status", "sendAfter");

-- CreateIndex
CREATE INDEX "CircleInvite_circleId_idx" ON "CircleInvite"("circleId");

-- CreateIndex
CREATE INDEX "CircleMember_userId_idx" ON "CircleMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "CircleMember_circleId_userId_key" ON "CircleMember"("circleId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Nudge_circleId_fromUserId_toUserId_localDate_key" ON "Nudge"("circleId", "fromUserId", "toUserId", "localDate");

-- CreateIndex
CREATE UNIQUE INDEX "GapCover_sessionId_key" ON "GapCover"("sessionId");

-- CreateIndex
CREATE INDEX "GapCover_circleId_byUserId_weekStart_idx" ON "GapCover"("circleId", "byUserId", "weekStart");

-- CreateIndex
CREATE UNIQUE INDEX "GapCover_circleId_forUserId_forLocalDate_key" ON "GapCover"("circleId", "forUserId", "forLocalDate");

-- CreateIndex
CREATE UNIQUE INDEX "Testimony_circleId_pointId_key" ON "Testimony"("circleId", "pointId");

-- CreateIndex
CREATE INDEX "CircleRequest_circleId_createdAt_idx" ON "CircleRequest"("circleId", "createdAt");

-- CreateIndex
CREATE INDEX "CircleRequest_pointId_idx" ON "CircleRequest"("pointId");

-- CreateIndex
CREATE INDEX "Verse_book_chapter_idx" ON "Verse"("book", "chapter");

-- CreateIndex
CREATE INDEX "WordOfTheDay_userId_verseId_idx" ON "WordOfTheDay"("userId", "verseId");

-- CreateIndex
CREATE INDEX "VerseFeedback_userId_createdAt_idx" ON "VerseFeedback"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "UserEngagement_segment_idx" ON "UserEngagement"("segment");

-- CreateIndex
CREATE INDEX "UserEngagement_lastActiveOn_idx" ON "UserEngagement"("lastActiveOn");

-- CreateIndex
CREATE UNIQUE INDEX "Organization_slug_key" ON "Organization"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "Organization_joinCode_key" ON "Organization"("joinCode");

-- CreateIndex
CREATE UNIQUE INDEX "OrgCampus_orgId_name_key" ON "OrgCampus"("orgId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "OrgAdmin_orgId_userId_key" ON "OrgAdmin"("orgId", "userId");

-- CreateIndex
CREATE INDEX "OrgMember_orgId_leftAt_idx" ON "OrgMember"("orgId", "leftAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrgMember_orgId_userId_key" ON "OrgMember"("orgId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "OrgInvite_tokenHash_key" ON "OrgInvite"("tokenHash");

-- CreateIndex
CREATE INDEX "OrgInvite_orgId_idx" ON "OrgInvite"("orgId");

-- CreateIndex
CREATE INDEX "OrgChallenge_orgId_startsOn_idx" ON "OrgChallenge"("orgId", "startsOn");

-- CreateIndex
CREATE INDEX "Campaign_orgId_createdAt_idx" ON "Campaign"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "CampaignRecipient_userId_sentAt_idx" ON "CampaignRecipient"("userId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignRecipient_campaignId_userId_key" ON "CampaignRecipient"("campaignId", "userId");

-- CreateIndex
CREATE INDEX "Report_status_createdAt_idx" ON "Report"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Report_targetType_targetId_idx" ON "Report"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "AuditLog_orgId_createdAt_idx" ON "AuditLog"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");

-- AddForeignKey
ALTER TABLE "AuthIdentity" ADD CONSTRAINT "AuthIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailToken" ADD CONSTRAINT "EmailToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushToken" ADD CONSTRAINT "PushToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Preferences" ADD CONSTRAINT "Preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DayTrack" ADD CONSTRAINT "DayTrack_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GraceDay" ADD CONSTRAINT "GraceDay_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MilestoneSeen" ADD CONSTRAINT "MilestoneSeen_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChapterRead" ADD CONSTRAINT "ChapterRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BiblePosition" ADD CONSTRAINT "BiblePosition_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Highlight" ADD CONSTRAINT "Highlight_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bookmark" ADD CONSTRAINT "Bookmark_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerPoint" ADD CONSTRAINT "PrayerPoint_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerPointVerse" ADD CONSTRAINT "PrayerPointVerse_pointId_fkey" FOREIGN KEY ("pointId") REFERENCES "PrayerPoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerSession" ADD CONSTRAINT "PrayerSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerSessionPoint" ADD CONSTRAINT "PrayerSessionPoint_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PrayerSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerSessionPoint" ADD CONSTRAINT "PrayerSessionPoint_pointId_fkey" FOREIGN KEY ("pointId") REFERENCES "PrayerPoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sermon" ADD CONSTRAINT "Sermon_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SermonProgress" ADD CONSTRAINT "SermonProgress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SermonProgress" ADD CONSTRAINT "SermonProgress_sermonId_fkey" FOREIGN KEY ("sermonId") REFERENCES "Sermon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SermonNote" ADD CONSTRAINT "SermonNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SermonNote" ADD CONSTRAINT "SermonNote_sermonId_fkey" FOREIGN KEY ("sermonId") REFERENCES "Sermon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanProgress" ADD CONSTRAINT "PlanProgress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanProgress" ADD CONSTRAINT "PlanProgress_planId_fkey" FOREIGN KEY ("planId") REFERENCES "ReadingPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxItem" ADD CONSTRAINT "InboxItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushOutbox" ADD CONSTRAINT "PushOutbox_inboxItemId_fkey" FOREIGN KEY ("inboxItemId") REFERENCES "InboxItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushOutbox" ADD CONSTRAINT "PushOutbox_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Circle" ADD CONSTRAINT "Circle_challengeId_fkey" FOREIGN KEY ("challengeId") REFERENCES "Challenge"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CircleInvite" ADD CONSTRAINT "CircleInvite_circleId_fkey" FOREIGN KEY ("circleId") REFERENCES "Circle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CircleMember" ADD CONSTRAINT "CircleMember_circleId_fkey" FOREIGN KEY ("circleId") REFERENCES "Circle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CircleMember" ADD CONSTRAINT "CircleMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Nudge" ADD CONSTRAINT "Nudge_circleId_fkey" FOREIGN KEY ("circleId") REFERENCES "Circle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Nudge" ADD CONSTRAINT "Nudge_fromUserId_fkey" FOREIGN KEY ("fromUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Nudge" ADD CONSTRAINT "Nudge_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GapCover" ADD CONSTRAINT "GapCover_circleId_fkey" FOREIGN KEY ("circleId") REFERENCES "Circle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GapCover" ADD CONSTRAINT "GapCover_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PrayerSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GapCover" ADD CONSTRAINT "GapCover_byUserId_fkey" FOREIGN KEY ("byUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GapCover" ADD CONSTRAINT "GapCover_forUserId_fkey" FOREIGN KEY ("forUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Testimony" ADD CONSTRAINT "Testimony_circleId_fkey" FOREIGN KEY ("circleId") REFERENCES "Circle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Testimony" ADD CONSTRAINT "Testimony_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestimonyAmen" ADD CONSTRAINT "TestimonyAmen_testimonyId_fkey" FOREIGN KEY ("testimonyId") REFERENCES "Testimony"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestimonyAmen" ADD CONSTRAINT "TestimonyAmen_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CircleRequest" ADD CONSTRAINT "CircleRequest_circleId_fkey" FOREIGN KEY ("circleId") REFERENCES "Circle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CircleRequest" ADD CONSTRAINT "CircleRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RequestPrayer" ADD CONSTRAINT "RequestPrayer_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "CircleRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RequestPrayer" ADD CONSTRAINT "RequestPrayer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserThemeScore" ADD CONSTRAINT "UserThemeScore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WordOfTheDay" ADD CONSTRAINT "WordOfTheDay_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WordOfTheDay" ADD CONSTRAINT "WordOfTheDay_verseId_fkey" FOREIGN KEY ("verseId") REFERENCES "Verse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerseFeedback" ADD CONSTRAINT "VerseFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerseFeedback" ADD CONSTRAINT "VerseFeedback_verseId_fkey" FOREIGN KEY ("verseId") REFERENCES "Verse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserEngagement" ADD CONSTRAINT "UserEngagement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgCampus" ADD CONSTRAINT "OrgCampus_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgAdmin" ADD CONSTRAINT "OrgAdmin_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgAdmin" ADD CONSTRAINT "OrgAdmin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgMember" ADD CONSTRAINT "OrgMember_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgMember" ADD CONSTRAINT "OrgMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgMember" ADD CONSTRAINT "OrgMember_campusId_fkey" FOREIGN KEY ("campusId") REFERENCES "OrgCampus"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgInvite" ADD CONSTRAINT "OrgInvite_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgChallenge" ADD CONSTRAINT "OrgChallenge_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgChallenge" ADD CONSTRAINT "OrgChallenge_challengeId_fkey" FOREIGN KEY ("challengeId") REFERENCES "Challenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgChallengeMember" ADD CONSTRAINT "OrgChallengeMember_orgChallengeId_fkey" FOREIGN KEY ("orgChallengeId") REFERENCES "OrgChallenge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgChallengeMember" ADD CONSTRAINT "OrgChallengeMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Report" ADD CONSTRAINT "Report_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
