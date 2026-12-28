import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

const COOKIE_NAME = "dhd_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

interface SessionRecord {
  expiresAt: number;
}

export class AuthService {
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(
    private readonly pin: string,
    private readonly secret: string,
  ) {}

  get enabled(): boolean {
    return this.pin.length > 0;
  }

  cookieName(): string {
    return COOKIE_NAME;
  }

  verifyPin(candidate: string): boolean {
    const left = crypto.createHash("sha256").update(this.pin).digest();
    const right = crypto.createHash("sha256").update(candidate).digest();
    return crypto.timingSafeEqual(left, right);
  }

  issueSession(): string {
    const token = crypto.randomBytes(32).toString("hex");
    const signed = this.sign(token);
    this.sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
    return signed;
  }

  revoke(signedToken: string | undefined): void {
    const token = this.unwrap(signedToken);
    if (token) this.sessions.delete(token);
  }

  sweepExpired(now = Date.now()): number {
    let removed = 0;
    for (const [token, session] of this.sessions) {
      if (session.expiresAt < now) {
        this.sessions.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  isValid(signedToken: string | undefined): boolean {
    if (!this.enabled) return true;
    const token = this.unwrap(signedToken);
    if (!token) return false;
    const session = this.sessions.get(token);
    if (!session) return false;
    if (session.expiresAt < Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  readToken(req: Request): string | undefined {
    const header = req.header("authorization");
    if (header?.toLowerCase().startsWith("bearer ")) {
      return header.slice(7).trim();
    }
    const cookie = req.cookies?.[COOKIE_NAME];
    return typeof cookie === "string" ? cookie : undefined;
  }

  middleware = (req: Request, res: Response, next: NextFunction): void => {
    if (!this.enabled) {
      next();
      return;
    }
    if (this.isValid(this.readToken(req))) {
      next();
      return;
    }
    res.status(401).json({ error: "Authentication required" });
  };

  private sign(token: string): string {
    const mac = crypto.createHmac("sha256", this.secret).update(token).digest("hex");
    return `${token}.${mac}`;
  }

  private unwrap(signedToken: string | undefined): string | null {
    if (!signedToken) return null;
    const dot = signedToken.lastIndexOf(".");
    if (dot <= 0) return null;
    const token = signedToken.slice(0, dot);
    const mac = signedToken.slice(dot + 1);
    const expected = crypto.createHmac("sha256", this.secret).update(token).digest("hex");
    const left = Buffer.from(mac);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
      return null;
    }
    return token;
  }
}
