/**
 * Rate limiting middleware to prevent abuse and DDoS attacks
 */

import type { Request, Response, NextFunction } from 'express';

interface RateLimitStore {
  [key: string]: {
    count: number;
    resetTime: number;
  };
}

class RateLimiter {
  private store: RateLimitStore = {};
  private readonly windowMs: number;
  private readonly maxRequests: number;

  constructor(windowMs: number, maxRequests: number) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;

    // Clean up expired entries every minute
    setInterval(() => this.cleanup(), 60000);
  }

  private cleanup(): void {
    const now = Date.now();
    for (const key in this.store) {
      if (this.store[key].resetTime < now) {
        delete this.store[key];
      }
    }
  }

  private getKey(req: Request): string {
    // Use IP address for rate limiting
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const path = req.path;
    return `${ip}:${path}`;
  }

  check(req: Request): { allowed: boolean; remaining: number; resetTime: number } {
    const key = this.getKey(req);
    const now = Date.now();

    // Clean up expired entry if exists
    if (this.store[key] && this.store[key].resetTime < now) {
      delete this.store[key];
    }

    // Initialize or get existing entry
    if (!this.store[key]) {
      this.store[key] = {
        count: 1,
        resetTime: now + this.windowMs,
      };
      return {
        allowed: true,
        remaining: this.maxRequests - 1,
        resetTime: this.store[key].resetTime,
      };
    }

    // Check if limit exceeded
    if (this.store[key].count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        resetTime: this.store[key].resetTime,
      };
    }

    // Increment counter
    this.store[key].count++;
    return {
      allowed: true,
      remaining: this.maxRequests - this.store[key].count,
      resetTime: this.store[key].resetTime,
    };
  }
}

// Different rate limits for different endpoint types
export const rateLimiters = {
  // Strict rate limit for auth endpoints (prevent brute force)
  auth: new RateLimiter(15 * 60 * 1000, 5), // 5 requests per 15 minutes
  
  // Moderate rate limit for write operations
  write: new RateLimiter(60 * 1000, 20), // 20 requests per minute
  
  // Generous rate limit for read operations
  read: new RateLimiter(60 * 1000, 100), // 100 requests per minute
  
  // Very strict for payment processing
  payment: new RateLimiter(60 * 1000, 10), // 10 requests per minute
};

/**
 * Rate limiting middleware factory
 */
export function rateLimit(type: keyof typeof rateLimiters) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const limiter = rateLimiters[type];
    const result = limiter.check(req);

    // Set rate limit headers
    res.setHeader('X-RateLimit-Limit', limiter['maxRequests']);
    res.setHeader('X-RateLimit-Remaining', result.remaining);
    res.setHeader('X-RateLimit-Reset', new Date(result.resetTime).toISOString());

    if (!result.allowed) {
      const resetDate = new Date(result.resetTime);
      res.status(429).json({
        error: 'Too many requests',
        message: `Rate limit exceeded. Please try again after ${resetDate.toISOString()}`,
        retryAfter: Math.ceil((result.resetTime - Date.now()) / 1000),
      });
      return;
    }
    // They can only continue if they are allowed
    next();
  };
}
