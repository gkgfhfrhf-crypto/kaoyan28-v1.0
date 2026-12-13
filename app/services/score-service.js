/* Single write/read score service with idempotent legacy migration (does not touch legacy keys). */
import { createScoreRecord, fromLegacyExamEntry, fromLegacyScoreEntry, toFormalRecord } from "../domain/score/model.js";

export function createScoreService({ repo }) {
  if (!repo) throw new Error("score-service requires a repo");

  return {
    async record(entry, opts = {}) {
      const rec = createScoreRecord(entry);
      const existing = await repo.get("scores", rec.scoreId);
      if (existing && existing.confirmed) {
        const same = existing.score === rec.score && existing.maxScore === rec.maxScore
          && existing.type === rec.type && (existing.examKey || null) === (rec.examKey || null);
        if (same) return { ...existing, idempotent: true };
        if (!opts.allowRevision) {
          const conflictRec = {
            conflictId: `cnf_${rec.scoreId}_${Date.now().toString(36)}`,
            scoreId: rec.scoreId,
            paperId: rec.paperId,
            existingScore: existing.score,
            incomingScore: rec.score,
            existingRevision: existing.revision || 1,
            createdAt: new Date().toISOString(),
            status: "pending"
          };
          try { await repo.put("conflicts", conflictRec); } catch { /* repo without conflicts store */ }
          return { ok: false, conflict: true, conflictRecord: conflictRec, existing, incoming: rec };
        }
        const revised = createScoreRecord({
          ...existing,
          ...rec,
          scoreId: existing.scoreId,
          revision: (Number(existing.revision) || 1) + 1,
          updatedAt: new Date().toISOString()
        });
        await repo.put("scores", revised);
        return revised;
      }
      await repo.put("scores", rec);
      return rec;
    },

    async update(scoreId, patch = {}) {
      const cur = await repo.get("scores", scoreId);
      if (!cur) throw new Error(`Score not found: ${scoreId}`);
      const next = createScoreRecord({
        ...cur,
        ...patch,
        scoreId: cur.scoreId,
        revision: (Number(cur.revision) || 1) + 1,
        updatedAt: new Date().toISOString()
      });
      await repo.put("scores", next);
      return next;
    },

    async remove(scoreId) {
      const cur = await repo.get("scores", scoreId);
      if (!cur) return { ok: false, removed: false };
      await repo.delete("scores", scoreId);
      return { ok: true, removed: true, scoreId };
    },

    async list(filter = {}) {
      const all = await repo.getAll("scores");
      return all.filter(r => {
        if (filter.type && r.type !== filter.type) return false;
        if (filter.sub && r.sub !== filter.sub) return false;
        if (filter.paperId && r.paperId !== filter.paperId) return false;
        if (filter.confirmed != null && r.confirmed !== Boolean(filter.confirmed)) return false;
        return true;
      });
    },

    async getForPaper(paperId) {
      return this.list({ paperId });
    },

    async toFormal(scoreId, opts) {
      const cur = await repo.get("scores", scoreId);
      if (!cur) throw new Error(`Score not found: ${scoreId}`);
      const promoted = toFormalRecord(cur, opts);
      await repo.put("scores", promoted);
      return promoted;
    },

    // Idempotent atomic read-only import from legacy state.exams + state.scores; NEVER deletes legacy keys
    async migrateLegacyState({ exams = {}, scores = {} } = {}, migrationId = "mig_scores_legacy_v1") {
      if (typeof repo.putBatch !== "function") {
        throw new Error("ATOMIC_BATCH_REQUIRED: repo.putBatch is required for safe legacy score migration");
      }
      const existingMig = await repo.get("migrations", migrationId);
      if (existingMig) {
        return { skipped: true, migrated: 0, migrationId };
      }
      const existingScores = await repo.getAll("scores");
      const existingIds = new Set(existingScores.map(r => r.scoreId));
      const toInsert = [];

      for (const [recordDate, subMap] of Object.entries(exams || {})) {
        if (!subMap || typeof subMap !== "object") continue;
        for (const [sub, entry] of Object.entries(subMap)) {
          const rec = fromLegacyExamEntry(recordDate, sub, entry);
          if (rec && !existingIds.has(rec.scoreId)) {
            existingIds.add(rec.scoreId);
            toInsert.push(rec);
          }
        }
      }
      for (const [key, entry] of Object.entries(scores || {})) {
        const rec = fromLegacyScoreEntry(key, entry);
        if (rec && !existingIds.has(rec.scoreId)) {
          existingIds.add(rec.scoreId);
          toInsert.push(rec);
        }
      }

      const migRecord = {
        id: migrationId,
        appliedAt: new Date().toISOString(),
        checksum: `count:${toInsert.length}`
      };

      await repo.putBatch(toInsert, migRecord);
      return { skipped: false, migrated: toInsert.length, migrationId };
    }
  };
}
