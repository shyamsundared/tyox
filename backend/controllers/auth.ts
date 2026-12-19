import bcrypt from "bcrypt";
import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { db } from "../../db/db";
import { GUEST_PREFIX, takeGuestSlot } from "../demo";
import { jwtSecret } from "../middleware/authmiddleware";
import { authSchema } from "../schemas";

// demo: true marks a guest account, so the api can apply the demo limits without a db lookup.
// the token is signed, so a user can't add the flag to their own token or remove it
function createToken(userId: string, demo = false): string {
    return jwt.sign(demo ? { sub: userId, demo: true } : { sub: userId }, jwtSecret, { algorithm: "HS256", expiresIn: "24h" });
}

export async function signup(req: Request, res: Response) {
    const result = authSchema.safeParse(req.body);
    if (!result.success) {
        res.status(400).json({ error: result.error.issues.map((issue) => issue.message).join(". ") });
        return;
    }

    try {
        const { username, password } = result.data;
        const existing = await db.orm.public.User.where({ username }).first();
        if (existing) {
            res.status(409).json({ error: "username is already taken" });
            return;
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        const user = await db.orm.public.User.create({ username, password: hashedPassword });
        res.status(201).json({ id: user.id, username: user.username, token: createToken(user.id) });
    } catch (error) {
        console.error("Signup failed:", error);
        res.status(500).json({ error: "could not create the account" });
    }
}

export async function login(req: Request, res: Response) {
    const result = authSchema.safeParse(req.body);
    if (!result.success) {
        res.status(400).json({ error: result.error.issues.map((issue) => issue.message).join(". ") });
        return;
    }

    try {
        const { username, password } = result.data;
        const user = await db.orm.public.User.where({ username }).first();
        if (!user || !(await bcrypt.compare(password, user.password))) {
            res.status(401).json({ error: "invalid username or password" });
            return;
        }
        res.json({ id: user.id, username: user.username, token: createToken(user.id) });
    } catch (error) {
        console.error("Login failed:", error);
        res.status(500).json({ error: "could not log in" });
    }
}

// one click on "Try the demo" makes a new guest account and logs it in. the password is random
// and never shown, so nobody can log in to a guest account later. the guest keeps working until
// its token expires
export async function demoLogin(_req: Request, res: Response) {
    if (!takeGuestSlot()) {
        res.status(429).json({ error: "The demo is busy today. Please create an account instead." });
        return;
    }

    try {
        const username = `${GUEST_PREFIX}${randomBytes(4).toString("hex")}`;
        const password = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
        const user = await db.orm.public.User.create({ username, password });
        res.status(201).json({ id: user.id, username: user.username, token: createToken(user.id, true) });
    } catch (error) {
        console.error("Demo login failed:", error);
        res.status(500).json({ error: "could not start the demo" });
    }
}
