import express from "express";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, transaction, utcTimestamp } from "./db.js";
import { createAuth, hashPassword, verifyPassword } from "./auth.js";
import { GeminiConfigurationError, generateQuestionHint, generateQuizData, generateFlashcardData, normalizeAnswer, questionTypes, validateQuiz, validateFlashcards } from "./quiz.js";
import { randomUUID } from "node:crypto";

const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clientDist = join(dirname(fileURLToPath(import.meta.url)), "..", "client", "dist");
const quizAccess = `(z.owner_id = ? OR EXISTS (
  SELECT 1 FROM study_sets s
  WHERE s.study_set_id = z.study_set_id AND s.owner_id = z.owner_id
    AND s.visibility = 'public'
    AND s.moderation_status = 'visible'
))`;

export function createApp(database = openDatabase(), quizGenerator = generateQuizData, hintGenerator = generateQuestionHint, flashcardGenerator = generateFlashcardData) {
  const app = express();
  const auth = createAuth(database);

  function recordAudit(adminId, action, targetType,
    targetId, previousValue, newValue) {

    database.prepare(`
      INSERT INTO admin_audit_logs (
        admin_id, action, target_type, target_id,
        previous_value, new_value
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      adminId,
      action,
      targetType,
      targetId,
      JSON.stringify(previousValue),
      JSON.stringify(newValue)
    );
  }
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(auth.attach);

  app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

  app.post("/api/auth/register", (req, res) => {
    const displayName = typeof req.body?.displayName === "string" ? req.body.displayName.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (!displayName || displayName.length > 100 || email.length > 255 || !validEmail.test(email) ||
        typeof password !== "string" || password.length < 8 || password.length > 256) {
      return res.status(400).json({ error: "Enter a name, valid email, and password of at least 8 characters." });
    }
    if (database.prepare("SELECT 1 FROM users WHERE email=?").get(email)) {
      return res.status(409).json({ error: "That email is already registered." });
    }
    const result = database.prepare("INSERT INTO users(email,password_hash,display_name) VALUES (?,?,?)")
      .run(email, hashPassword(password), displayName);
    const userId = Number(result.lastInsertRowid);
    const csrfToken = auth.startSession(userId, res);
    return res.status(201).json({
      user: { userId, email, displayName, bio: null, role: "student", accountStatus: "active" },
      csrfToken
    });
  });

  app.post("/api/auth/login", (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    const user = database.prepare("SELECT * FROM users WHERE email=?").get(email);
    if (!user || user.account_status !== "active" || typeof password !== "string" ||
        !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: "Email or password is incorrect, or the account is unavailable." });
    }
    const csrfToken = auth.startSession(user.user_id, res);
    return res.json({
      user: { userId: user.user_id, email: user.email, displayName: user.display_name,
        bio: user.bio, role: user.role, accountStatus: user.account_status },
      csrfToken
    });
  });

  app.get("/api/auth/me", auth.requireAuth, (req, res) => {
    res.json({ user: req.user, csrfToken: req.session.csrf_token });
  });

  app.post("/api/auth/logout", auth.requireCsrf, (req, res) => {
    auth.endSession(req, res);
    res.json({ ok: true });
  });

  app.patch("/api/auth/profile", auth.requireCsrf, (req, res) => {
    const displayName = typeof req.body?.displayName === "string" ? req.body.displayName.trim() : "";
    const bio = typeof req.body?.bio === "string" ? req.body.bio.trim() : "";
    if (!displayName || displayName.length > 100 || bio.length > 1000) {
      return res.status(400).json({ error: "Invalid profile information." });
    }
    database.prepare("UPDATE users SET display_name=?,bio=? WHERE user_id=?")
      .run(displayName, bio, req.user.userId);
    res.json({ user: { ...req.user, displayName, bio } });
  });

  app.post("/api/auth/password", auth.requireCsrf, (req, res) => {
    const currentPassword = req.body?.currentPassword;
    const newPassword = req.body?.newPassword;
    const user = database.prepare("SELECT password_hash FROM users WHERE user_id=?").get(req.user.userId);
    if (typeof currentPassword !== "string" || !verifyPassword(currentPassword, user.password_hash) ||
        typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 256) {
      return res.status(400).json({ error: "Current password or new password is invalid." });
    }
    transaction(database, () => {
      database.prepare("UPDATE users SET password_hash=? WHERE user_id=?")
        .run(hashPassword(newPassword), req.user.userId);
      database.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=? AND session_id<>? AND revoked_at IS NULL")
        .run(utcTimestamp(), req.user.userId, req.session.session_id);
    });
    res.json({ ok: true });
  });


  //  Upload a text file for quiz generation
  app.post("/api/study-files", auth.requireCsrf, (req, res) => {
    const filename =
      typeof req.body?.filename === "string"
        ? req.body.filename.trim()
        : "";

    const rawContent =
      typeof req.body?.content === "string"
        ? req.body.content
        : "";
    const content = rawContent.trim();
    const fileSize = Buffer.byteLength(rawContent, "utf8");

    if (
      !filename ||
      filename.length > 255 ||
      !filename.toLowerCase().endsWith(".txt")
    ) {
      return res.status(400).json({
        error: "Only .txt study files are supported."
      });
    }

    if (content.length < 20 || content.length > 20000) {
      return res.status(400).json({
        error: "The file must contain 20 to 20,000 characters."
      });
    }
    if (fileSize > 60000) {
      return res.status(400).json({ error: "The selected file is too large." });
    }

    const storageKey = `inline:${randomUUID()}`;

    const result = database.prepare(`
      INSERT INTO study_files (
        owner_id,
        original_name,
        mime_type,
        storage_key,
        extracted_text,
        file_size,
        processing_status
      )
      VALUES (?, ?, ?, ?, ?, ?, 'completed')
    `).run(
      req.user.userId,
      filename,
      "text/plain",
      storageKey,
      content,
      fileSize
    );

    res.status(201).json({
      fileId: Number(result.lastInsertRowid),
      filename,
      content,
      fileSize,
      processingStatus: "completed"
    });
  });


  //  Retrieve a previously uploaded study file
  app.get("/api/study-files/:id", auth.requireAuth, (req, res) => {
    const fileId = Number(req.params.id);

    if (!Number.isSafeInteger(fileId) || fileId <= 0) {
      return res.status(400).json({
        error: "Invalid file ID."
      });
    }

    const file = database.prepare(`
      SELECT
        file_id AS fileId,
        original_name AS filename,
        extracted_text AS content,
        file_size AS fileSize,
        processing_status AS processingStatus,
        uploaded_at AS uploadedAt
      FROM study_files
      WHERE file_id = ?
        AND owner_id = ?
    `).get(fileId, req.user.userId);

    if (!file) {
      return res.status(404).json({
        error: "Study file not found."
      });
    }

    res.json({ file });
  });


  app.post("/api/generate-quiz", auth.requireCsrf, async (req, res) => {
    const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : "";
    const difficulty = req.body?.difficulty;
    if (notes.length < 20 || notes.length > 20_000) {
      return res.status(400).json({ error: "Please provide 20 to 20,000 characters of study notes." });
    }
    if (!["easy", "medium", "hard"].includes(difficulty)) {
      return res.status(400).json({ error: "Choose easy, medium, or hard difficulty." });
    }
    const { questionType = "multiple_choice", questionCount = 5 } = req.body;
    if (!questionTypes.includes(questionType)) {
      return res.status(400).json({ error: "Choose a supported question format." });
    }
    const minimum = questionType === "mixed" ? 2 : 1;
    if (!Number.isInteger(questionCount) || questionCount < minimum || questionCount > 20) {
      return res.status(400).json({ error: `Choose a whole number between ${minimum} and 20.` });
    }
    const settings = { questionType, questionCount };
    const studySetId = req.body?.studySetId ?? null;
    if (studySetId !== null && (!Number.isSafeInteger(studySetId) || studySetId <= 0)) {
      return res.status(400).json({ error: "Choose a valid study set." });
    }
    if (studySetId !== null && !database.prepare("SELECT 1 FROM study_sets WHERE study_set_id=? AND owner_id=?")
      .get(studySetId, req.user.userId)) return res.status(404).json({ error: "Study set not found." });
    let data;
    try {
      ({ data } = await quizGenerator(notes, difficulty, settings));
      if (!validateQuiz(data, settings)) throw new Error("Invalid quiz response");
    } catch (error) {
      if (!(error instanceof GeminiConfigurationError)) {
        console.warn("Quiz generation failed", { questionType, questionCount, providerStatus: Number.isInteger(error?.status) ? error.status : undefined });
      }
      if (error instanceof GeminiConfigurationError) {
        return res.status(503).json({ error: "Quiz generation is unavailable. This deployment needs a Gemini API key." });
      }
      if (error?.status === 429) {
        return res.status(503).json({ error: "Gemini is rate limiting quiz requests. Wait and try again." });
      }
      if (error?.status === 503) {
        return res.status(503).json({ error: "Gemini is temporarily unavailable. Please try again shortly." });
      }
      return res.status(503).json({ error: "Could not generate a valid quiz. Try again or adjust your notes." });
    }
    const saved = transaction(database, () => {
      const quizId = Number(database.prepare(`
        INSERT INTO quizzes(owner_id,title,source_text,difficulty,question_type,requested_count,study_set_id)
        VALUES (?,?,?,?,?,?,?)
      `).run(req.user.userId, data.title, notes, difficulty, questionType, questionCount, studySetId).lastInsertRowid);
      const questions = data.questions.map((question, index) => {
        const type = question.questionType ?? "multiple_choice";
        const correctText = type === "fill_blank" ? question.correctText.trim() : null;
        const questionId = Number(database.prepare(`
          INSERT INTO questions(quiz_id,position,question_type,prompt,correct_text,explanation)
          VALUES (?,?,?,?,?,?)
        `).run(quizId, index + 1, type, question.questionText, correctText, question.explanation).lastInsertRowid);
        const choices = type === "multiple_choice" ? question.choices : [];
        choices.forEach((choice, optionIndex) => {
          database.prepare(`
            INSERT INTO question_options(question_id,position,option_text,is_correct)
            VALUES (?,?,?,?)
          `).run(questionId, optionIndex + 1, choice, optionIndex === question.correctAnswerIndex ? 1 : 0);
        });
        return { questionId, questionType: type, questionText: question.questionText, choices };
      });
      const flashcards = Array.isArray(data.flashcards)
        ? data.flashcards.filter((card) => typeof card?.front === "string" && typeof card.back === "string").slice(0, 5)
        : [];
      return { title: data.title, summary: typeof data.summary === "string" ? data.summary : "",
        flashcards, quizId, questions, difficulty, questionType, canEdit: true, studySetId };
    });
    res.status(201).json(saved);
  });

  // Retrieve quizzes owned by the current user
  app.get("/api/quizzes", auth.requireAuth, (req, res) => {
    const quizzes = database.prepare(`
      SELECT
        z.quiz_id AS quizId,
        z.title,
        z.difficulty,
        z.question_type AS questionType,
        z.study_set_id AS studySetId,
        z.created_at AS createdAt,
        (SELECT COUNT(*) FROM questions q
         WHERE q.quiz_id = z.quiz_id) AS questionCount
      FROM quizzes z
      WHERE z.owner_id = ?
      ORDER BY z.created_at DESC, z.quiz_id DESC
    `).all(req.user.userId);

    res.json({ quizzes });
  });

  app.get("/api/quizzes/:id", auth.requireAuth, (req, res) => {
    const quizId = Number(req.params.id);
    if (!Number.isSafeInteger(quizId) || quizId <= 0) return res.status(400).json({ error: "Invalid quiz." });
    const quiz = database.prepare(`
      SELECT z.quiz_id AS quizId, z.owner_id AS ownerId, z.study_set_id AS studySetId,
             z.title, z.difficulty, z.question_type AS questionType
      FROM quizzes z WHERE z.quiz_id = ? AND ${quizAccess}
    `).get(quizId, req.user.userId);
    if (!quiz) return res.status(404).json({ error: "Quiz not found." });
    const options = database.prepare(`
      SELECT option_text AS choice FROM question_options WHERE question_id = ? ORDER BY position
    `);
    const questions = database.prepare(`
      SELECT question_id AS questionId, question_type AS questionType, prompt AS questionText
      FROM questions WHERE quiz_id = ? ORDER BY position
    `).all(quizId).map((question) => ({
      ...question, choices: options.all(question.questionId).map(({ choice }) => choice)
    }));
    const { ownerId, ...practiceQuiz } = quiz;
    res.json({ ...practiceQuiz, questions, canEdit: ownerId === req.user.userId });
  });

  app.put("/api/quizzes/:id/study-set", auth.requireCsrf, (req, res) => {
    const quizId = Number(req.params.id);
    const studySetId = req.body?.studySetId;
    if (![quizId, studySetId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      return res.status(400).json({ error: "Choose a valid quiz and study set." });
    }
    const userId = req.user.userId;
    const result = database.prepare(`
      UPDATE quizzes SET study_set_id = ?
      WHERE quiz_id = ? AND owner_id = ?
        AND EXISTS (SELECT 1 FROM study_sets WHERE study_set_id = ? AND owner_id = ?)
    `).run(studySetId, quizId, userId, studySetId, userId);
    if (!result.changes) return res.status(404).json({ error: "Quiz or study set not found." });
    res.json({ studySetId });
  });

  app.post("/api/questions/:id/hint", auth.requireCsrf, async (req, res) => {
    const questionId = Number(req.params.id);
    if (!Number.isSafeInteger(questionId) || questionId <= 0) {
      return res.status(400).json({ error: "Invalid question." });
    }
    const lookup = database.prepare(`
      SELECT q.prompt, q.hint, COALESCE(q.correct_text, o.option_text) AS correctAnswer
      FROM questions q JOIN quizzes z ON z.quiz_id=q.quiz_id
      LEFT JOIN question_options o ON o.question_id=q.question_id AND o.is_correct=1
      WHERE q.question_id=? AND ${quizAccess}
    `);
    const question = lookup.get(questionId, req.user.userId);
    if (!question) return res.status(404).json({ error: "Question not found." });
    if (question.hint) return res.json({ hint: question.hint });
    let hint;
    try {
      hint = (await hintGenerator(question))?.trim();
      if (!hint || hint.length > 400 || normalizeAnswer(hint) === normalizeAnswer(question.correctAnswer ?? "")) {
        throw new Error("Invalid hint response");
      }
    } catch {
      return res.status(503).json({ error: "A hint is unavailable. You can still answer this question." });
    }
    if (!lookup.get(questionId, req.user.userId)) return res.status(404).json({ error: "Question not found." });
    const saved = database.prepare(`
      UPDATE questions SET hint=COALESCE(NULLIF(hint,''),?) WHERE question_id=? RETURNING hint
    `).get(hint, questionId);
    res.json(saved);
  });

  app.get("/api/study-sets", auth.requireAuth, (req, res) => {
    const sets = database.prepare(`
      SELECT s.study_set_id AS studySetId, s.owner_id AS ownerId, s.title, s.description,
             s.topic, s.subject, s.visibility, s.moderation_status AS moderationStatus, s.created_at AS createdAt,
             u.display_name AS ownerName,
             EXISTS(SELECT 1 FROM favorite_study_sets f WHERE f.study_set_id=s.study_set_id AND f.user_id=?) AS isFavorite,
             (SELECT COUNT(*) FROM flashcards c WHERE c.study_set_id=s.study_set_id) AS cardCount,
             (SELECT COUNT(*) FROM quizzes z WHERE z.study_set_id=s.study_set_id AND z.owner_id=s.owner_id) AS quizCount
      FROM study_sets s JOIN users u ON u.user_id=s.owner_id
      WHERE s.owner_id=? OR (
        s.visibility='public'
        AND s.moderation_status='visible'
      )
      ORDER BY s.created_at DESC, s.study_set_id DESC
    `).all(req.user.userId, req.user.userId);
    res.json({ sets });
  });

  app.post("/api/study-sets", auth.requireCsrf, (req, res) => {
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
    const topic = typeof req.body?.topic === "string" ? req.body.topic.trim() : "";
    const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
    const { visibility = "private" } = req.body ?? {};
    if (!title || title.length > 150 || description.length > 1000 || topic.length > 100 ||
        subject.length > 100 || !["public", "private"].includes(visibility)) {
      return res.status(400).json({ error: "Enter a title and choose public or private visibility." });
    }
    const result = database.prepare(`
      INSERT INTO study_sets(owner_id,title,description,topic,subject,visibility)
      VALUES (?,?,?,?,?,?)
    `).run(req.user.userId, title, description, topic, subject, visibility);
    res.status(201).json({ studySetId: Number(result.lastInsertRowid) });
  });


  // UC9: Search public study sets
  app.get("/api/study-sets/search", auth.requireAuth, (req, res) => {
    const query = typeof req.query.q === "string"
      ? req.query.q.trim()
      : "";

    if (!query || query.length > 100) {
      return res.status(400).json({
        error: "Enter a search term between 1 and 100 characters."
      });
    }

    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;

    const sets = database.prepare(`
      SELECT
        s.study_set_id AS studySetId,
        s.owner_id AS ownerId,
        s.title,
        s.description,
        s.topic,
        s.subject,
        s.visibility,
        u.display_name AS ownerName
      FROM study_sets s
      JOIN users u ON u.user_id = s.owner_id
      WHERE s.visibility = 'public'
        AND s.moderation_status = 'visible'
        AND (
          s.title LIKE ? ESCAPE '\\'
          OR s.topic LIKE ? ESCAPE '\\'
          OR s.subject LIKE ? ESCAPE '\\'
          OR s.description LIKE ? ESCAPE '\\'
        )
      ORDER BY s.created_at DESC
      LIMIT 50
    `).all(pattern, pattern, pattern, pattern);

    res.json({ sets });
  });


  app.get("/api/study-sets/:id", auth.requireAuth, (req, res) => {
    const studySetId = Number(req.params.id);
    if (!Number.isSafeInteger(studySetId) || studySetId <= 0) return res.status(400).json({ error: "Invalid study set." });
    const set = database.prepare(`
      SELECT s.study_set_id AS studySetId, s.owner_id AS ownerId, s.title, s.description,
             s.topic, s.subject, s.visibility, s.moderation_status AS moderationStatus, u.display_name AS ownerName
      FROM study_sets s JOIN users u ON u.user_id=s.owner_id
      WHERE s.study_set_id=? AND (s.owner_id=? OR (
        s.visibility='public'
        AND s.moderation_status='visible'
      ))
    `).get(studySetId, req.user.userId);
    if (!set) return res.status(404).json({ error: "Study set not found." });
    const cards = database.prepare(`
      SELECT flashcard_id AS flashcardId, front_text AS front, back_text AS back
      FROM flashcards WHERE study_set_id=? ORDER BY flashcard_id
    `).all(studySetId);
    const quizzes = database.prepare(`
      SELECT quiz_id AS quizId, title, difficulty, question_type AS questionType,
             requested_count AS questionCount
      FROM quizzes WHERE study_set_id = ? AND owner_id = ? ORDER BY quiz_id DESC
    `).all(studySetId, set.ownerId);
    res.json({ set, cards, quizzes });
  });

  app.patch("/api/study-sets/:id", auth.requireCsrf, (req, res) => {
    const studySetId = Number(req.params.id);
    const visibility = req.body?.visibility;
    if (!Number.isSafeInteger(studySetId) || studySetId <= 0 || !["public", "private"].includes(visibility)) {
      return res.status(400).json({ error: "Invalid visibility." });
    }
    const result = database.prepare("UPDATE study_sets SET visibility=?,updated_at=CURRENT_TIMESTAMP WHERE study_set_id=? AND owner_id=?")
      .run(visibility, studySetId, req.user.userId);
    if (!result.changes) return res.status(404).json({ error: "Study set not found." });
    res.json({ ok: true });
  });

  //  Retrieve comments on a public study set
  app.get("/api/study-sets/:id/comments", auth.requireAuth, (req, res) => {
    const studySetId = Number(req.params.id);

    if (!Number.isSafeInteger(studySetId) || studySetId <= 0) {
      return res.status(400).json({
        error: "Invalid study set."
      });
    }

    const set = database.prepare(`
      SELECT study_set_id
      FROM study_sets
      WHERE study_set_id = ?
        AND visibility = 'public'
        AND moderation_status = 'visible'
    `).get(studySetId);

    if (!set) {
      return res.status(404).json({
        error: "Public study set not found."
      });
    }

    const comments = database.prepare(`
      SELECT
        c.comment_id AS commentId,
        c.body,
        c.status,
        c.created_at AS createdAt,
        u.display_name AS authorName
      FROM study_set_comments c
      JOIN users u ON u.user_id = c.author_id
      WHERE c.study_set_id = ?
        AND (c.status = 'visible' OR ? = 'admin')
      ORDER BY c.created_at ASC, c.comment_id ASC
    `).all(studySetId, req.user.role);

    res.json({ comments });
  });


  //  Post a comment on a public study set
  app.post("/api/study-sets/:id/comments", auth.requireCsrf, (req, res) => {
    const studySetId = Number(req.params.id);

    const body = typeof req.body?.body === "string"
      ? req.body.body.trim()
      : "";

    if (!Number.isSafeInteger(studySetId) || studySetId <= 0) {
      return res.status(400).json({
        error: "Invalid study set."
      });
    }

    if (!body || body.length > 2000) {
      return res.status(400).json({
        error: "Enter a comment between 1 and 2000 characters."
      });
    }

    const set = database.prepare(`
      SELECT study_set_id
      FROM study_sets
      WHERE study_set_id = ?
        AND visibility = 'public'
        AND moderation_status = 'visible'
    `).get(studySetId);

    if (!set) {
      return res.status(404).json({
        error: "Public study set not found."
      });
    }

    const result = database.prepare(`
      INSERT INTO study_set_comments
        (study_set_id, author_id, body)
      VALUES (?, ?, ?)
    `).run(studySetId, req.user.userId, body);

    res.status(201).json({
      commentId: Number(result.lastInsertRowid),
      body
    });
  });


  app.patch("/api/study-sets/:id/comments/:commentId", auth.requireAdmin, auth.requireCsrf, (req, res) => {
    const studySetId = Number(req.params.id);
    const commentId = Number(req.params.commentId);
    const status = req.body?.status;
    if (![studySetId, commentId].every((id) => Number.isSafeInteger(id) && id > 0) ||
        !["visible", "hidden"].includes(status)) {
      return res.status(400).json({ error: "Invalid comment or visibility." });
    }
    const previous = database.prepare(`
      SELECT c.status
      FROM study_set_comments c
      JOIN study_sets s
        ON s.study_set_id = c.study_set_id
      WHERE c.comment_id = ?
        AND c.study_set_id = ?
        AND s.visibility = 'public'
    `).get(commentId, studySetId);

    if (!previous) {
      return res.status(404).json({
        error: "Public comment not found."
      });
    }

    transaction(database, () => {
      if (previous.status !== status) {
        database.prepare(`
          UPDATE study_set_comments SET status=?
          WHERE comment_id=? AND study_set_id=?
        `).run(status, commentId, studySetId);

        recordAudit(
          req.user.userId,
          status === "hidden"
            ? "COMMENT_HIDDEN"
            : "COMMENT_RESTORED",
          "comment",
          commentId,
          previous,
          { status }
        );
      }
    });

    res.json({ status });
  });

  app.post("/api/study-sets/:id/flashcards", auth.requireCsrf, (req, res) => {
    const studySetId = Number(req.params.id);
    const front = typeof req.body?.front === "string" ? req.body.front.trim() : "";
    const back = typeof req.body?.back === "string" ? req.body.back.trim() : "";
    if (!Number.isSafeInteger(studySetId) || studySetId <= 0 || !front || !back ||
        front.length > 500 || back.length > 2000) {
      return res.status(400).json({ error: "Enter a flashcard front and back." });
    }
    const set = database.prepare("SELECT 1 FROM study_sets WHERE study_set_id=? AND owner_id=?")
      .get(studySetId, req.user.userId);
    if (!set) return res.status(404).json({ error: "Study set not found." });
    const result = database.prepare("INSERT INTO flashcards(study_set_id,front_text,back_text) VALUES (?,?,?)")
      .run(studySetId, front, back);
    res.status(201).json({ flashcardId: Number(result.lastInsertRowid) });
  });

  app.post("/api/study-sets/:id/generate-flashcards", auth.requireCsrf, async (req, res) => {
    const studySetId = Number(req.params.id);
    const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : "";
    const count = req.body?.count;
    if (!Number.isSafeInteger(studySetId) || studySetId <= 0 ||
        notes.length < 20 || notes.length > 20000 || !Number.isInteger(count) || count < 1 || count > 20) {
      return res.status(400).json({ error: "Provide 20–20,000 characters of notes and choose 1–20 flashcards." });
    }
    if (!database.prepare("SELECT 1 FROM study_sets WHERE study_set_id=? AND owner_id=?")
      .get(studySetId, req.user.userId)) return res.status(404).json({ error: "Study set not found." });
    let cards;
    try {
      cards = await flashcardGenerator(notes, count);
      if (!validateFlashcards(cards, count)) throw new Error("Invalid flashcards");
    } catch (error) {
      console.warn("Flashcard generation failed", {
        providerStatus: Number.isInteger(error?.status) ? error.status : undefined,
        errorType: error?.name,
        returnedCount: Array.isArray(cards) ? cards.length : null
      });
      const message = error instanceof GeminiConfigurationError
        ? "Flashcard generation is unavailable. This deployment needs a Gemini API key."
        : error?.status === 429 ? "Gemini is rate limiting requests. Wait and try again."
          : error?.status === 503 ? "Gemini is temporarily unavailable. Please try again shortly."
          : "Could not generate valid flashcards. Try again or adjust your notes.";
      return res.status(503).json({ error: message });
    }
    transaction(database, () => {
      const insert = database.prepare("INSERT INTO flashcards(study_set_id,front_text,back_text) VALUES (?,?,?)");
      for (const card of cards) insert.run(studySetId, card.front.trim(), card.back.trim());
    });
    res.status(201).json({ count: cards.length });
  });

  app.put("/api/study-sets/:id/favorite", auth.requireCsrf, (req, res) => {
    const studySetId = Number(req.params.id);
    if (!Number.isSafeInteger(studySetId) || studySetId <= 0) return res.status(400).json({ error: "Invalid study set." });
    const set = database.prepare("SELECT 1 FROM study_sets WHERE study_set_id=? AND (owner_id=? OR (visibility='public' AND moderation_status='visible'))")
      .get(studySetId, req.user.userId);
    if (!set) return res.status(404).json({ error: "Study set not found." });
    database.prepare("INSERT OR IGNORE INTO favorite_study_sets(user_id,study_set_id) VALUES (?,?)")
      .run(req.user.userId, studySetId);
    res.json({ ok: true });
  });

  app.delete("/api/study-sets/:id/favorite", auth.requireCsrf, (req, res) => {
    const studySetId = Number(req.params.id);
    if (!Number.isSafeInteger(studySetId) || studySetId <= 0) return res.status(400).json({ error: "Invalid study set." });
    database.prepare("DELETE FROM favorite_study_sets WHERE user_id=? AND study_set_id=?")
      .run(req.user.userId, studySetId);
    res.json({ ok: true });
  });


  // UC14: Bookmark an individual quiz question
  app.put("/api/question-bookmarks/:id", auth.requireCsrf, (req, res) => {
    const questionId = Number(req.params.id);

    if (!Number.isSafeInteger(questionId) || questionId <= 0) {
      return res.status(400).json({
        error: "Invalid question ID."
      });
    }

    const question = database.prepare(`
      SELECT q.question_id
      FROM questions q
      JOIN quizzes z ON z.quiz_id = q.quiz_id
      WHERE q.question_id = ?
        AND ${quizAccess}
    `).get(questionId, req.user.userId);

    if (!question) {
      return res.status(404).json({
        error: "Question not found."
      });
    }

    database.prepare(`
      INSERT OR IGNORE INTO question_bookmarks
        (user_id, question_id)
      VALUES (?, ?)
    `).run(req.user.userId, questionId);

    res.json({
      ok: true,
      bookmarked: true
    });
  });


  // UC14: Retrieve the user's bookmarked questions
  app.get("/api/question-bookmarks", auth.requireAuth, (req, res) => {
    const bookmarks = database.prepare(`
      SELECT
        b.question_id AS questionId,
        z.quiz_id AS quizId,
        b.created_at AS bookmarkedAt,
        q.prompt AS questionText,
        CASE WHEN z.owner_id = b.user_id OR EXISTS (
          SELECT 1 FROM quiz_attempts a
          WHERE a.quiz_id = z.quiz_id AND a.user_id = b.user_id AND a.completed_at IS NOT NULL
        ) THEN q.explanation END AS explanation,
        z.title AS quizTitle
      FROM question_bookmarks b
      JOIN questions q
        ON q.question_id = b.question_id
      JOIN quizzes z
        ON z.quiz_id = q.quiz_id
      WHERE b.user_id = ?
        AND ${quizAccess}
      ORDER BY b.created_at DESC, b.question_id DESC
    `).all(req.user.userId, req.user.userId);

    res.json({ bookmarks });
  });


  // UC14: Remove a bookmarked question
  app.delete("/api/question-bookmarks/:id", auth.requireCsrf, (req, res) => {
    const questionId = Number(req.params.id);

    if (!Number.isSafeInteger(questionId) || questionId <= 0) {
      return res.status(400).json({
        error: "Invalid question ID."
      });
    }

    database.prepare(`
      DELETE FROM question_bookmarks
      WHERE user_id = ?
        AND question_id = ?
    `).run(req.user.userId, questionId);

    res.json({
      ok: true,
      bookmarked: false
    });
  });


  app.post("/api/quiz-attempts", auth.requireCsrf, (req, res) => {
    const quizId = Number(req.body?.quizId);
    const selectedAnswers = req.body?.answers;
    if (!Number.isSafeInteger(quizId) || quizId <= 0 || !Array.isArray(selectedAnswers)) {
      return res.status(400).json({ error: "Invalid quiz submission." });
    }
    const quiz = database.prepare(`SELECT z.quiz_id FROM quizzes z WHERE z.quiz_id=? AND ${quizAccess}`)
      .get(quizId, req.user.userId);
    if (!quiz) return res.status(404).json({ error: "Quiz not found." });
    const questions = database.prepare("SELECT * FROM questions WHERE quiz_id=? ORDER BY position")
      .all(quizId);
    if (selectedAnswers.length !== questions.length || questions.length === 0) {
      return res.status(400).json({ error: "Answer every question before submitting." });
    }
    const answers = [];
    for (let index = 0; index < questions.length; index++) {
      const question = questions[index];
      const selection = selectedAnswers[index];
      if (question.question_type === "fill_blank") {
        if (typeof selection !== "string" || selection.length > 500 || !normalizeAnswer(selection)) {
          return res.status(400).json({ error: "Enter a short answer for every fill-in-the-blank question." });
        }
        answers.push({ questionId: question.question_id, optionId: null, answerText: selection.trim(),
          correct: Number(normalizeAnswer(selection) === normalizeAnswer(question.correct_text ?? "")) });
        continue;
      }
      const options = database.prepare("SELECT * FROM question_options WHERE question_id=? ORDER BY position")
        .all(question.question_id);
      if (!Number.isInteger(selection) || selection < 0 || selection >= options.length) {
        return res.status(400).json({ error: "Choose one valid answer for each multiple-choice question." });
      }
      answers.push({ questionId: question.question_id, optionId: options[selection].option_id,
        answerText: null, correct: options[selection].is_correct });
    }
    const score = answers.reduce((sum, answer) => sum + answer.correct, 0);
    const attemptId = transaction(database, () => {
      const result = database.prepare(`
        INSERT INTO quiz_attempts(quiz_id,user_id,completed_at,score_percent) VALUES (?,?,?,?)
      `).run(quizId, req.user.userId, utcTimestamp(), score * 100 / answers.length);
      const newId = Number(result.lastInsertRowid);
      for (const answer of answers) {
        database.prepare(`
          INSERT INTO attempt_answers(attempt_id,question_id,quiz_id,selected_option_id,answer_text,is_correct)
          VALUES (?,?,?,?,?,?)
        `).run(newId, answer.questionId, quizId, answer.optionId, answer.answerText, answer.correct);
      }
      return newId;
    });
    res.status(201).json({ attemptId, score, total: answers.length, questions: reviewQuestions(database, attemptId) });
  });

  app.get("/api/quiz-attempts", auth.requireAuth, (req, res) => {
    const attempts = database.prepare(`
      SELECT a.attempt_id AS attemptId, a.quiz_id AS quizId, z.title, z.difficulty, a.completed_at AS date,
             SUM(aa.is_correct) AS score, COUNT(aa.question_id) AS total, ${quizAccess} AS canRetake
      FROM quiz_attempts a JOIN quizzes z ON z.quiz_id=a.quiz_id
      JOIN attempt_answers aa ON aa.attempt_id=a.attempt_id
      WHERE a.user_id=? AND a.completed_at IS NOT NULL
      GROUP BY a.attempt_id ORDER BY a.completed_at DESC, a.attempt_id DESC
    `).all(req.user.userId, req.user.userId);
    res.json({ attempts });
  });

  app.get("/api/quiz-attempts/:id", auth.requireAuth, (req, res) => {
    const attemptId = Number(req.params.id);
    if (!Number.isSafeInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({ error: "Invalid attempt." });
    }
    const attempt = database.prepare(`
      SELECT a.attempt_id AS attemptId, q.title, q.difficulty, a.completed_at AS date,
             a.quiz_id AS quizId FROM quiz_attempts a JOIN quizzes q ON q.quiz_id=a.quiz_id
      WHERE a.attempt_id=? AND a.user_id=? AND a.completed_at IS NOT NULL
    `).get(attemptId, req.user.userId);
    if (!attempt) return res.status(404).json({ error: "Attempt not found." });
    const questions = reviewQuestions(database, attemptId);
    res.json({ attempt, questions, score: questions.reduce((sum, question) => sum + Number(question.isCorrect), 0),
      total: questions.length });
  });

  // Admin dashboard statistics
  // Administrator study set management
  app.get("/api/admin/study-sets", auth.requireAdmin, (_req, res) => {
    const sets = database.prepare(`
      SELECT
        s.study_set_id AS studySetId,
        s.title,
        s.visibility,
        s.moderation_status AS moderationStatus,
        s.created_at AS createdAt,
        u.display_name AS ownerName,
        (SELECT COUNT(*) FROM quizzes z
          WHERE z.study_set_id = s.study_set_id) AS quizCount,
        (SELECT COUNT(*) FROM flashcards f
          WHERE f.study_set_id = s.study_set_id) AS cardCount,
        (SELECT COUNT(*) FROM study_set_comments c
          WHERE c.study_set_id = s.study_set_id) AS commentCount
      FROM study_sets s
      JOIN users u ON u.user_id = s.owner_id
      WHERE s.visibility = 'public'
        OR s.moderation_status = 'hidden'
      ORDER BY s.created_at DESC, s.study_set_id DESC
    `).all();

    res.json({ sets });
  });

  // Hide or restore a study set
  app.patch("/api/admin/study-sets/:id",
    auth.requireAdmin, auth.requireCsrf, (req, res) => {

    const studySetId = Number(req.params.id);
    const status = req.body?.status;

    if (!Number.isSafeInteger(studySetId) ||
        studySetId <= 0 ||
        !["visible", "hidden"].includes(status)) {
      return res.status(400).json({
        error: "Invalid study set or moderation status."
      });
    }

    const previous = database.prepare(`
      SELECT moderation_status AS status
      FROM study_sets
      WHERE study_set_id = ?
        AND (visibility = 'public'
          OR moderation_status = 'hidden')
    `).get(studySetId);

    if (!previous) {
      return res.status(404).json({
        error: "Study set not found."
      });
    }

    transaction(database, () => {
      if (previous.status !== status) {
        database.prepare(`
          UPDATE study_sets
          SET moderation_status = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE study_set_id = ?
        `).run(status, studySetId);

        recordAudit(
          req.user.userId,
          status === "hidden"
            ? "STUDY_SET_HIDDEN"
            : "STUDY_SET_RESTORED",
          "study_set",
          studySetId,
          previous,
          { status }
        );
      }
    });

    res.json({ status });
  });

  // Centralized comment moderation
  app.get("/api/admin/comments", auth.requireAdmin, (_req, res) => {
    const comments = database.prepare(`
      SELECT
        c.comment_id AS commentId,
        c.study_set_id AS studySetId,
        c.body,
        c.status,
        c.created_at AS createdAt,
        s.title AS studySetTitle,
        s.moderation_status AS studySetStatus,
        u.display_name AS authorName
      FROM study_set_comments c
      JOIN study_sets s ON s.study_set_id = c.study_set_id
      JOIN users u ON u.user_id = c.author_id
      WHERE s.visibility = 'public'
      ORDER BY c.created_at DESC, c.comment_id DESC
    `).all();

    res.json({ comments });
  });

  // Retrieve administrative action history
  app.get("/api/admin/audit-logs", auth.requireAdmin, (_req, res) => {
    const logs = database.prepare(`
      SELECT
        l.audit_id AS auditId,
        l.admin_id AS adminId,
        u.display_name AS adminName,
        l.action,
        l.target_type AS targetType,
        l.target_id AS targetId,
        l.previous_value AS previousValue,
        l.new_value AS newValue,
        l.created_at AS createdAt
      FROM admin_audit_logs l
      JOIN users u ON u.user_id = l.admin_id
      ORDER BY l.created_at DESC, l.audit_id DESC
      LIMIT 500
    `).all();

    res.json({ logs });
  });

  app.get("/api/admin/dashboard", auth.requireAdmin, (_req, res) => {
    const stats = database.prepare(`
      SELECT
        (SELECT COUNT(*) FROM users) AS totalUsers,
        (SELECT COUNT(*) FROM users
          WHERE account_status = 'active') AS activeUsers,
        (SELECT COUNT(*) FROM users
          WHERE account_status = 'suspended') AS suspendedUsers,
        (SELECT COUNT(*) FROM users
          WHERE role = 'admin') AS totalAdmins,
        (SELECT COUNT(*) FROM quizzes) AS totalQuizzes,
        (SELECT COUNT(*) FROM study_sets) AS totalStudySets,
        (SELECT COUNT(*) FROM study_sets
          WHERE visibility = 'public'
            AND moderation_status = 'visible') AS publicStudySets,
        (SELECT COUNT(*) FROM study_sets
          WHERE moderation_status = 'hidden') AS hiddenStudySets,
        (SELECT COUNT(*) FROM study_sets
          WHERE visibility = 'private') AS privateStudySets,
        (SELECT COUNT(*) FROM quiz_attempts
          WHERE completed_at IS NOT NULL) AS completedAttempts,
        (SELECT COUNT(*) FROM question_bookmarks) AS savedQuestions,
        (SELECT COUNT(*) FROM study_set_comments) AS totalComments,
        (SELECT COUNT(*) FROM study_set_comments
          WHERE status = 'hidden') AS hiddenComments
    `).get();

    res.json({ stats });
  });

  app.get("/api/admin/users", auth.requireAdmin, (_req, res) => {
    const users = database.prepare(`
      SELECT user_id AS userId,email,display_name AS displayName,role,
             account_status AS accountStatus FROM users ORDER BY user_id
    `).all();
    res.json({ users });
  });

  app.patch("/api/admin/users/:id", auth.requireAdmin, auth.requireCsrf, (req, res) => {
    const userId = Number(req.params.id);
    const { role, accountStatus } = req.body || {};
    if (!Number.isSafeInteger(userId) || userId <= 0 ||
        !["student", "admin"].includes(role) || !["active", "suspended"].includes(accountStatus)) {
      return res.status(400).json({ error: "Invalid role or status." });
    }
    if (userId === req.user.userId && (role !== "admin" || accountStatus !== "active")) {
      return res.status(400).json({ error: "You cannot remove your own admin access." });
    }
    const previous = database.prepare(`
      SELECT role, account_status AS accountStatus
      FROM users WHERE user_id = ?
    `).get(userId);

    if (!previous) {
      return res.status(404).json({ error: "User not found." });
    }

    transaction(database, () => {
      database.prepare(`
        UPDATE users SET role=?, account_status=?
        WHERE user_id=?
      `).run(role, accountStatus, userId);

      if (accountStatus === "suspended") {
        database.prepare(`
          UPDATE sessions SET revoked_at=?
          WHERE user_id=? AND revoked_at IS NULL
        `).run(utcTimestamp(), userId);
      }

      if (previous.role !== role ||
          previous.accountStatus !== accountStatus) {
        recordAudit(
          req.user.userId,
          "USER_UPDATED",
          "user",
          userId,
          previous,
          { role, accountStatus }
        );
      }
    });

    res.json({ ok: true });
  });

  if (existsSync(join(clientDist, "index.html"))) {
    app.use(express.static(clientDist));
  }
  app.use((_req, res) => res.status(404).json({ error: "Not found." }));

  app.use((error, _req, res, _next) => {
    console.error(error);
    if (res.headersSent) return;
    res.status(500).json({ error: "Server error. Please try again." });
  });
  return app;
}


function reviewQuestions(database, attemptId) {
  const rows = database.prepare(`
    SELECT q.question_id, q.prompt, q.explanation, q.question_type, q.correct_text,
           aa.selected_option_id, aa.answer_text, aa.is_correct
    FROM attempt_answers aa JOIN questions q ON q.question_id=aa.question_id
    WHERE aa.attempt_id=? ORDER BY q.position
  `).all(attemptId);
  return rows.map((row) => {
    const options = database.prepare(`
      SELECT option_id,option_text,is_correct FROM question_options WHERE question_id=? ORDER BY position
    `).all(row.question_id);
    return {
      questionId: row.question_id,
      questionType: row.question_type,
      questionText: row.prompt,
      explanation: row.explanation,
      correctText: row.correct_text,
      selectedText: row.answer_text,
      isCorrect: Boolean(row.is_correct),
      choices: options.map((option) => option.option_text),
      correctAnswerIndex: options.findIndex((option) => option.is_correct === 1),
      selectedAnswerIndex: options.findIndex((option) => option.option_id === row.selected_option_id)
    };
  });
}
