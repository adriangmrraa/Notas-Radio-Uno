import { Router, Request, Response } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { register, login, verifyEmail, forgotPassword, resetPassword, getMe, switchTenant, listMyTenants } from '../services/authService.js';
import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';

const router = Router();

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos. Intenta de nuevo en 15 minutos.' },
});

/** Operaciones sobre tokens (reset, verify): mucho más acotadas. */
const tokenLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos con tokens. Espera 15 minutos.' },
});

const registerSchema = z.object({
    email: z.string().email('Email invalido'),
    password: z.string().min(8, 'La contrasena debe tener al menos 8 caracteres'),
    fullName: z.string().min(2, 'El nombre debe tener al menos 2 caracteres'),
    organizationName: z.string().min(2, 'El nombre de la organizacion debe tener al menos 2 caracteres'),
});

const loginSchema = z.object({
    email: z.string().email('Email invalido'),
    password: z.string().min(1, 'Contrasena requerida'),
});

// POST /api/auth/register
router.post('/register', authLimiter, async (req: Request, res: Response) => {
    try {
        const data = registerSchema.parse(req.body);
        const result = await register(data);
        res.status(201).json(result);
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            res.status(400).json({ error: err.issues[0].message });
            return;
        }
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[Auth] Register error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// POST /api/auth/login
router.post('/login', authLimiter, async (req: Request, res: Response) => {
    try {
        const data = loginSchema.parse(req.body);
        const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress;
        const userAgent = req.headers['user-agent'];
        const result = await login(data, ipAddress, userAgent);
        res.cookie('token', result.accessToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
            maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
            path: '/',
        });
        res.json(result);
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            res.status(400).json({ error: err.issues[0].message });
            return;
        }
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[Auth] Login error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// POST /api/auth/logout — borra la cookie httpOnly `token`.
//
// SIN requireAuth a propósito: tiene que funcionar aunque el JWT ya esté
// vencido o la cookie sea inválida — el objetivo es justamente eliminarla.
// Las opciones de clearCookie replican las del set en /login y
// /switch-tenant (path '/' es lo único que afecta al match; secure/sameSite
// se repiten por consistencia).
router.post('/logout', (_req: Request, res: Response) => {
    res.clearCookie('token', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
        path: '/',
    });
    res.json({ ok: true });
});

// GET /api/auth/verify-email?token=xxx
router.get('/verify-email', tokenLimiter, async (req: Request, res: Response) => {
    try {
        const token = req.query.token as string;
        if (!token) {
            res.status(400).json({ error: 'Token requerido' });
            return;
        }
        const result = await verifyEmail(token);
        res.json(result);
    } catch (err: any) {
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message });
            return;
        }
        console.error('[Auth] Verify error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// POST /api/auth/forgot-password
router.post('/forgot-password', authLimiter, async (req: Request, res: Response) => {
    try {
        const { email } = req.body;
        if (!email) {
            res.status(400).json({ error: 'Email requerido' });
            return;
        }
        const result = await forgotPassword(email);
        res.json(result);
    } catch (err: any) {
        console.error('[Auth] Forgot password error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// POST /api/auth/reset-password
router.post('/reset-password', tokenLimiter, async (req: Request, res: Response) => {
    try {
        const { token, password } = req.body;
        if (!token || !password) {
            res.status(400).json({ error: 'Token y contrasena requeridos' });
            return;
        }
        if (password.length < 8) {
            res.status(400).json({ error: 'La contrasena debe tener al menos 8 caracteres' });
            return;
        }
        const result = await resetPassword(token, password);
        res.json(result);
    } catch (err: any) {
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message });
            return;
        }
        console.error('[Auth] Reset password error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// GET /api/auth/me (protegido)
router.get('/me', requireAuth, async (req: Request, res: Response) => {
    try {
        const result = await getMe(req.auth!.userId, req.auth!.activeTenantId ?? null);
        res.json(result);
    } catch (err: any) {
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[Auth] GetMe error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// GET /api/auth/tenants — membresías del usuario (switcher)
router.get('/tenants', requireAuth, async (req: Request, res: Response) => {
    try {
        res.json(await listMyTenants(req.auth!.userId));
    } catch (err: any) {
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[Auth] Tenants error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// POST /api/auth/switch-tenant — cambia el tenant activo de la sesión (B-2)
const switchTenantSchema = z.object({
    tenantId: z.string().uuid('tenantId invalido'),
});

router.post('/switch-tenant', requireAuth, async (req: Request, res: Response) => {
    try {
        const { tenantId } = switchTenantSchema.parse(req.body);
        const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress;
        const userAgent = req.headers['user-agent'];
        const result = await switchTenant(req.auth!.userId, tenantId, ipAddress, userAgent);

        res.cookie('token', result.accessToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
            maxAge: 7 * 24 * 60 * 60 * 1000,
            path: '/',
        });

        res.json(result);
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            res.status(400).json({ error: err.issues[0].message });
            return;
        }
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[Auth] Switch tenant error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

export { router as authRouter };
