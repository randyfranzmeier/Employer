/**
 * Security middleware: CORS, headers, request size limits
 */

import type { Express, Request, Response, NextFunction } from 'express';
import express from 'express';

/**
 * Configure CORS headers
 */
export function setupCors() {
  const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || ['*'];

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;

    if (allowedOrigins.includes('*') || (origin && allowedOrigins.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }

    if (req.method === 'OPTIONS') {
      res.status(200).end();
      return;
    }

    next();
}
}

/**
 * Security headers middleware
 */
  export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  // Prevent XSS attacks
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');

  // Prevent clickjacking
  res.setHeader('Content-Security-Policy', "default-src 'self'");

  // Prevent MIME type sniffing
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  next();
}

/**
 * Request size limit configuration
 */
export function configureBodyParser(app: Express): void {
  // JSON body parser with size limit (10MB)
  app.use(
    express.json({
      limit: '10mb',
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf;
      },
    })
  );

  // URL encoded body parser with size limit (1MB)
  app.use(
    express.urlencoded({
      extended: false,
      limit: '1mb',
    })
  );
}
