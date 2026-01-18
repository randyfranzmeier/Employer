/**
 * Validation and sanitization utilities
 */

import { z } from 'zod';
import { AppError, ErrorCode } from './errors';

/**
 * Validate and sanitize input using Zod schema
 */
export function validateInput<T>(
  schema: z.ZodSchema<T>,
  input: unknown,
  errorMessage = 'Invalid input'
): T {
  const result = schema.safeParse(input);

  if (!result.success) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      errorMessage,
      400,
      result.error.errors
    );
  }

  return result.data;
}

/**
 * Sanitize string input to prevent XSS
 */
export function sanitizeString(input: string, maxLength?: number): string {
  let sanitized = input
    .trim()
    .replace(/[<>]/g, '') // Remove potential HTML tags
    .replace(/javascript:/gi, '') // Remove javascript: protocol
    .replace(/on\w+=/gi, ''); // Remove event handlers

  if (maxLength && sanitized.length > maxLength) {
    sanitized = sanitized.substring(0, maxLength);
  }

  return sanitized;
}

/**
 * Validate Solana wallet address format
 */
export function validateWalletAddress(address: string): string {
  const trimmed = address.trim();
  
  // Basic validation - should be base58 and 32-44 chars
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Invalid wallet address format',
      400
    );
  }

  return trimmed;
}

/**
 * Validate SOL amount
 */
export function validateSolAmount(amount: number | string, maxAmount?: number): number {
  const parsed = typeof amount === 'string' ? parseFloat(amount) : amount;

  if (isNaN(parsed) || parsed <= 0) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Amount must be a positive number',
      400
    );
  }

  if (maxAmount && parsed > maxAmount) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      `Amount exceeds maximum allowed (${maxAmount} SOL)`,
      400
    );
  }

  return parsed;
}

/**
 * Validate username (alphanumeric, underscore, hyphen, 3-30 chars)
 */
export function validateUsername(username: string): string {
  const trimmed = username.trim();

  if (!/^[a-zA-Z0-9_-]{3,30}$/.test(trimmed)) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Username must be 3-30 characters and contain only letters, numbers, underscores, and hyphens',
      400
    );
  }

  return trimmed.toLowerCase();
}

/**
 * Validate password strength
 */
export function validatePassword(password: string): string {
  if (password.length < 8) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Password must be at least 8 characters long',
      400
    );
  }

  if (password.length > 128) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      'Password must be less than 128 characters',
      400
    );
  }

  return password;
}

/**
 * Validate UUID format
 */
export function validateId(id: string, fieldName = 'ID'): string {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  
  if (!uuidRegex.test(id)) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      `Invalid ${fieldName} format`,
      400
    );
  }

  return id;
}
