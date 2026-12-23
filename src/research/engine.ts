import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const RESEARCH_PHASES = [
  "discovery", "evidence", "cross_validation", "deep_analysis",
  "gap_analysis", "architecture", "implementation", "verification",
  "scientific_review", "synthesis"
] as const;
export type ResearchPhase = (typeof RESEARCH_PHASES)[number];
export type ResearchStatus = "idle" | "running" | "success" | "empty" | "error";
export type EvidenceKind = "documentation" | "repository" | "paper" | "test" | "measurement" | "interview" | "other";
export type ClaimVerdict = "supported" | "contradicted" | "unverified";

export interface ResearchEvidence {
  readonly id: string;
  readonly kind: EvidenceKind;
  readonly title: string;
  readonly reference: string;
  readonly excerpt: string;
  readonly collectedAt: string;
}
export interface ResearchClaim {
  readonly id: string;
  readonly statement: string;
  readonly verdict: ClaimVerdict;
  readonly evidenceIds: readonly string[];
  readonly rationale: string;
  readonly confidence: number;
}
export interface ResearchReport {
  readonly generatedAt: string;
  readonly sessionId: string;
  readonly title: string;
  readonly executiveSummary: string;
  readonly verifiedFindings: readonly ResearchClaim[];
  readonly contradictedFindings: readonly ResearchClaim[];
  readonly unverifiedFindings: readonly ResearchClaim[];
  readonly evidenceRegister: readonly ResearchEvidence[];
  readonly gaps: readonly string[];
  readonly nextActions: readonly string[];
  readonly completion: { readonly completedPhases: number; readonly totalPhases: number; readonly ratio: number };
  readonly integrityNote: string;
}
export interface ResearchSession {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly goal: string;
  readonly scope: string;
  readonly status: ResearchStatus;
  readonly currentPhase: ResearchPhase;
  readonly completedPhases: readonly ResearchPhase[];
  readonly evidence: readonly ResearchEvidence[];
  readonly claims: readonly ResearchClaim[];
  readonly report: ResearchReport | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface ResearchStore {
  list(): Promise<readonly ResearchSession[]>;
  get(id: string): Promise<ResearchSession | null>;
  put(session: ResearchSession): Promise<void>;
}
export interface CreateResearchInput { readonly goal: string; readonly scope: string; readonly idempotencyKey: string; }

function boundedText(value: unknown, label: string, max: number, min = 1): string {
  if (typeof value !== "string") throw new Error(label + " must be text");
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) throw new Error(label + " length is invalid");
  return normalized;
}
function enumValue<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== "string" || !values.includes(value as T)) throw new Error("Unsupported " + label);
  return value as T;
}
function freezeSession(session: ResearchSession): ResearchSession {
  return Object.freeze({
    ...session,
    completedPhases: Object.freeze([...session.completedPhases]),
    evidence: Object.freeze([...session.evidence]),
    claims: Object.freeze(session.claims.map(claim => Object.freeze({ ...claim, evidenceIds: Object.freeze([...claim.evidenceIds]) })))
  });
}

export class MemoryResearchStore implements ResearchStore {
  private readonly sessions = new Map<string, ResearchSession>();
  async list(): Promise<readonly ResearchSession[]> { return Object.freeze([...this.sessions.values()]); }
  async get(id: string): Promise<ResearchSession | null> { return this.sessions.get(id) ?? null; }
  async put(session: ResearchSession): Promise<void> { this.sessions.set(session.id, freezeSession(session)); }
}

interface PersistedResearchState { readonly version: 1; readonly sessions: readonly ResearchSession[]; }

interface ResearchStoreLock {
  readonly nonce: string;
  readonly path: string;
  readonly handle: Awaited<ReturnType<typeof open>>;
}

const MAX_RESEARCH_STORE_BYTES = 32 * 1024 * 1024;
const RESEARCH_LOCK_TIMEOUT_MS = 10_000;
const RESEARCH_LOCK_RETRY_MS = 25;

export class JsonResearchStore implements ResearchStore {
  private state: PersistedResearchState = { version: 1, sessions: [] };
  private loaded = false;
  private tail: Promise<void> = Promise.resolve();
  private readonly filePath: string;
  private readonly lockPath: string;

  constructor(filePath: string) {
    if (filePath.trim().length === 0) throw new Error("Research store path is required");
    this.filePath = resolve(filePath);
    this.lockPath = this.filePath + ".lock";
  }

  private async reloadFromDisk(): Promise<void> {
    try {
      const metadata = await lstat(this.filePath);
      if (
        !metadata.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.size > MAX_RESEARCH_STORE_BYTES ||
        (metadata.mode & 0o077) !== 0
      ) {
        throw new Error("Research store file must be a private regular file within the size limit");
      }
      const raw = await readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" ||
          !("version" in parsed) || (parsed as { version: unknown }).version !== 1 ||
          !("sessions" in parsed) || !Array.isArray((parsed as { sessions: unknown }).sessions)) {
        throw new Error("Unsupported research store format");
      }
      const sessions = (parsed as PersistedResearchState).sessions;
      if (
        sessions.length > 5000 ||
        sessions.some(item =>
          item === null ||
          typeof item !== "object" ||
          typeof item.id !== "string" ||
          typeof item.idempotencyKey !== "string" ||
          !Array.isArray(item.evidence) ||
          !Array.isArray(item.claims)
        ) ||
        new Set(sessions.map(item => item.id)).size !== sessions.length ||
        new Set(sessions.map(item => item.idempotencyKey)).size !== sessions.length
      ) {
        throw new Error("Research store contains invalid or duplicate session records");
      }
      this.state = { version: 1, sessions: Object.freeze(sessions.map(freezeSession)) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Research store could not be loaded safely");
      }
      this.state = { version: 1, sessions: [] };
    }
    this.loaded = true;
  }

  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolveTail => { release = resolveTail; });
    await previous;
    try { return await operation(); } finally { release(); }
  }

  private async acquireLock(): Promise<ResearchStoreLock> {
    const startedAt = Date.now();
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    while (Date.now() - startedAt < RESEARCH_LOCK_TIMEOUT_MS) {
      const nonce = randomUUID();
      try {
        const handle = await open(this.lockPath, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ nonce, pid: process.pid, createdAt: new Date().toISOString() }), "utf8");
          await handle.sync();
          return { nonce, path: this.lockPath, handle };
        } catch (error) {
          await handle.close().catch(() => undefined);
          await unlink(this.lockPath).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new Error("Research store lock could not be acquired");
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, RESEARCH_LOCK_RETRY_MS));
      }
    }
    throw new Error("Research store is locked by another process; verify the owner before removing its lock file");
  }

  private async releaseLock(lock: ResearchStoreLock): Promise<void> {
    await lock.handle.close().catch(() => undefined);
    try {
      const raw = await readFile(lock.path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "nonce" in parsed &&
        (parsed as { nonce: unknown }).nonce === lock.nonce
      ) {
        await unlink(lock.path);
      }
    } catch {
      // A missing or replaced lock is not removed by this owner.
    }
  }

  private async persist(next: readonly ResearchSession[]): Promise<void> {
    const temporaryPath = this.filePath + "." + randomUUID() + ".tmp";
    const payload = JSON.stringify({ version: 1, sessions: next } satisfies PersistedResearchState);
    if (Buffer.byteLength(payload, "utf8") > MAX_RESEARCH_STORE_BYTES) {
      throw new Error("Research store capacity in bytes reached");
    }
    let temporaryHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      temporaryHandle = await open(temporaryPath, "wx", 0o600);
      await temporaryHandle.writeFile(payload, "utf8");
      await temporaryHandle.sync();
      await temporaryHandle.close();
      temporaryHandle = undefined;
      await rename(temporaryPath, this.filePath);
      try {
        const directoryHandle = await open(dirname(this.filePath), "r");
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      } catch {
        // Some supported filesystems do not expose directory fsync.
      }
    } catch {
      await temporaryHandle?.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      throw new Error("Research state could not be committed");
    }
  }

  async list(): Promise<readonly ResearchSession[]> {
    return this.serialized(async () => {
      await this.reloadFromDisk();
      return Object.freeze([...this.state.sessions]);
    });
  }

  async get(id: string): Promise<ResearchSession | null> {
    return this.serialized(async () => {
      await this.reloadFromDisk();
      return this.state.sessions.find(item => item.id === id) ?? null;
    });
  }

  async put(session: ResearchSession): Promise<void> {
    await this.serialized(async () => {
      const lock = await this.acquireLock();
      try {
        await this.reloadFromDisk();
        const persistedSession = this.state.sessions.find(item => item.id === session.id);
        if (
          persistedSession !== undefined &&
          Date.parse(session.updatedAt) <= Date.parse(persistedSession.updatedAt) &&
          JSON.stringify(session) !== JSON.stringify(persistedSession)
        ) {
          throw new Error("Research session changed concurrently; reload it before retrying the update");
        }
        const next = this.state.sessions.filter(item => item.id !== session.id);
        next.push(freezeSession(session));
        if (next.length > 5000) throw new Error("Research session capacity reached");
        const duplicateIdempotencyKey = next.find(item =>
          item.id !== session.id && item.idempotencyKey === session.idempotencyKey
        );
        if (duplicateIdempotencyKey !== undefined) {
          throw new Error("Research idempotency key is already owned by another session");
        }
        await this.persist(next);
        this.state = { version: 1, sessions: Object.freeze(next) };
      } finally {
        await this.releaseLock(lock);
      }
    });
  }
}

export class AetherResearchEngine {
  private createTail: Promise<void> = Promise.resolve();
  constructor(private readonly store: ResearchStore, private readonly clock: () => Date = () => new Date()) {}

  private readonly sessionTails = new Map<string, Promise<void>>();

  private async withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionTails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolveTail => { release = resolveTail; });
    this.sessionTails.set(sessionId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionTails.get(sessionId) === current) this.sessionTails.delete(sessionId);
    }
  }

  async create(input: CreateResearchInput): Promise<ResearchSession> {
    const previous = this.createTail;
    let release!: () => void;
    this.createTail = new Promise<void>(resolveTail => { release = resolveTail; });
    await previous;
    try {
      const goal = boundedText(input.goal, "goal", 2000);
      const scope = boundedText(input.scope, "scope", 4000);
      const idempotencyKey = boundedText(input.idempotencyKey, "idempotencyKey", 128);
      const existing = (await this.store.list()).find(item => item.idempotencyKey === idempotencyKey);
      if (existing) {
        if (existing.goal !== goal || existing.scope !== scope) throw new Error("Idempotency key conflict");
        return existing;
      }
      const now = this.clock().toISOString();
      const session: ResearchSession = freezeSession({
        id: randomUUID(), idempotencyKey, goal, scope, status: "running",
        currentPhase: RESEARCH_PHASES[0], completedPhases: [], evidence: [], claims: [],
        report: null, createdAt: now, updatedAt: now
      });
      await this.store.put(session);
      return session;
    } finally { release(); }
  }

  async get(id: string): Promise<ResearchSession> {
    const session = await this.store.get(boundedText(id, "sessionId", 64));
    if (!session) throw new Error("Research session not found");
    return session;
  }

  async addEvidence(sessionId: string, input: { kind: EvidenceKind; title: string; reference: string; excerpt?: string; evidenceId: string }): Promise<ResearchSession> {
    return this.withSessionLock(sessionId, async () => {
    const session = await this.get(sessionId);
    const id = boundedText(input.evidenceId, "evidenceId", 128);
    const kind = enumValue(input.kind, ["documentation", "repository", "paper", "test", "measurement", "interview", "other"] as const, "evidence kind");
    const title = boundedText(input.title, "title", 300);
    const reference = boundedText(input.reference, "reference", 2048);
    const excerpt = boundedText(input.excerpt ?? "", "excerpt", 2000, 0);
    const duplicate = session.evidence.find(item => item.id === id);
    if (duplicate) {
      if (duplicate.kind !== kind || duplicate.title !== title || duplicate.reference !== reference || duplicate.excerpt !== excerpt) {
        throw new Error("Evidence ID conflict");
      }
      return session;
    }
    if (session.evidence.length >= 1000) throw new Error("Evidence capacity reached");
    const next = freezeSession({ ...session, evidence: [...session.evidence, Object.freeze({ id, kind, title, reference, excerpt, collectedAt: this.clock().toISOString() })], report: null, updatedAt: this.clock().toISOString() });
    await this.store.put(next);
    return next;
    });
  }

  async addClaim(sessionId: string, input: { claimId: string; statement: string; verdict: ClaimVerdict; evidenceIds: readonly string[]; rationale: string; confidence: number }): Promise<ResearchSession> {
    return this.withSessionLock(sessionId, async () => {
    const session = await this.get(sessionId);
    const id = boundedText(input.claimId, "claimId", 128);
    const statement = boundedText(input.statement, "statement", 2000);
    const rationale = boundedText(input.rationale, "rationale", 2000);
    const verdict = enumValue(input.verdict, ["supported", "contradicted", "unverified"] as const, "claim verdict");
    if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) throw new Error("confidence must be between 0 and 1");
    if (!Array.isArray(input.evidenceIds) || input.evidenceIds.length > 100) throw new Error("Invalid evidenceIds");
    const evidenceIds = [...new Set(input.evidenceIds.map(value => boundedText(value, "evidenceId", 128)))];
    if (evidenceIds.some(value => !session.evidence.some(item => item.id === value))) throw new Error("Claim references unknown evidence");
    if (verdict === "supported" && evidenceIds.length === 0) throw new Error("Supported claims require evidence");
    const existing = session.claims.find(item => item.id === id);
    const claim: ResearchClaim = Object.freeze({ id, statement, verdict, evidenceIds: Object.freeze(evidenceIds), rationale, confidence: Math.round(input.confidence * 1000) / 1000 });
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(claim)) throw new Error("Claim ID conflict");
      return session;
    }
    if (session.claims.length >= 1000) throw new Error("Claim capacity reached");
    const next = freezeSession({ ...session, claims: [...session.claims, claim], report: null, updatedAt: this.clock().toISOString() });
    await this.store.put(next);
    return next;
    });
  }

  async completePhase(sessionId: string, phase: ResearchPhase): Promise<ResearchSession> {
    return this.withSessionLock(sessionId, async () => {
    const session = await this.get(sessionId);
    const target = enumValue(phase, RESEARCH_PHASES, "research phase");
    const targetIndex = RESEARCH_PHASES.indexOf(target);
    const currentIndex = RESEARCH_PHASES.indexOf(session.currentPhase);
    if (session.completedPhases.includes(target)) return session;
    if (targetIndex !== currentIndex) throw new Error("Research phases must be completed in sequence");
    const completed = [...session.completedPhases, target];
    const nextPhase = RESEARCH_PHASES[targetIndex + 1];
    const next = freezeSession({
      ...session, completedPhases: completed, report: null,
      currentPhase: nextPhase ?? target,
      status: nextPhase ? "running" : "success",
      updatedAt: this.clock().toISOString()
    });
    await this.store.put(next);
    return next;
    });
  }

  async report(sessionId: string): Promise<ResearchReport> {
    return this.withSessionLock(sessionId, async () => {
    const session = await this.get(sessionId);
    const verifiedFindings = session.claims.filter(item => item.verdict === "supported");
    const contradictedFindings = session.claims.filter(item => item.verdict === "contradicted");
    const unverifiedFindings = session.claims.filter(item => item.verdict === "unverified");
    const gaps = [
      ...(session.evidence.length === 0 ? ["Brak zarejestrowanych materiałów dowodowych."] : []),
      ...(unverifiedFindings.length ? [unverifiedFindings.length + " twierdzeń pozostaje nieweryfikowanych."] : []),
      ...(contradictedFindings.length ? [contradictedFindings.length + " twierdzeń ma dowody sprzeczne z tezą."] : []),
      ...(session.completedPhases.length < RESEARCH_PHASES.length ? ["Badanie nie przeszło wszystkich faz."] : [])
    ];
    const completion = Object.freeze({ completedPhases: session.completedPhases.length, totalPhases: RESEARCH_PHASES.length, ratio: session.completedPhases.length / RESEARCH_PHASES.length });
    const report: ResearchReport = Object.freeze({
      generatedAt: this.clock().toISOString(), sessionId: session.id, title: session.goal,
      executiveSummary: "Zarejestrowano " + session.evidence.length + " źródeł i " + session.claims.length + " twierdzeń. " +
        verifiedFindings.length + " twierdzeń ma status supported, " + contradictedFindings.length +
        " contradicted, a " + unverifiedFindings.length + " unverified. Ukończenie faz: " +
        session.completedPhases.length + "/" + RESEARCH_PHASES.length + ".",
      verifiedFindings: Object.freeze(verifiedFindings), contradictedFindings: Object.freeze(contradictedFindings),
      unverifiedFindings: Object.freeze(unverifiedFindings), evidenceRegister: Object.freeze([...session.evidence]),
      gaps: Object.freeze(gaps),
      nextActions: Object.freeze([
        "Zweryfikować każde twierdzenie na podstawie niezależnych źródeł.",
        "Uzupełnić brakujące dowody i jawnie opisać ograniczenia.",
        "Uruchomić testy regresji dla każdej zmiany kodu.",
        "Nie oznaczać zadania jako ukończonego bez artefaktu lub wyniku weryfikacji."
      ]),
      completion,
      integrityNote: "Status supported oznacza ocenę badawczą opartą na wskazanych dowodach, a nie formalny dowód prawdziwości. Raport nie tworzy źródeł ani wyników testów."
    });
    await this.store.put(freezeSession({ ...session, report, updatedAt: report.generatedAt }));
    return report;
    });
  }
}
