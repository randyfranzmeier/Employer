import {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  SystemProgram,
  LAMPORTS_PER_SOL,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import type { TransactionResult } from "@shared/schema";
import { withRetry } from "../utils/api-wrapper";
import { AppError, ErrorCode } from "../utils/errors";

// Solana RPC endpoints
const MAINNET_RPC = "https://api.mainnet-beta.solana.com";
const DEVNET_RPC = "https://api.devnet.solana.com";

// Use devnet for testing, mainnet for production
const isProduction = process.env.NODE_ENV === "production";
const RPC_ENDPOINT = isProduction ? MAINNET_RPC : DEVNET_RPC;

// Connection with timeout and commitment level
const connection = new Connection(RPC_ENDPOINT, {
  commitment: "confirmed",
  confirmTransactionInitialTimeout: 60000, // 60 seconds
});

const RPC_TIMEOUT = 30000; // 30 seconds for RPC calls
const MAX_RETRIES = 3;

/**
 * Get or create employer wallet from environment
 */
export function getEmployerWallet(): Keypair | null {
  const privateKey = process.env.EMPLOYER_WALLET_PRIVATE_KEY;
  if (!privateKey) {
    console.warn("EMPLOYER_WALLET_PRIVATE_KEY not set - payments will fail");
    return null;
  }

  try {
    const secretKey = bs58.decode(privateKey);
    return Keypair.fromSecretKey(secretKey);
  } catch (error) {
    console.error("Invalid employer wallet private key:", error);
    return null;
  }
}

/**
 * Get SOL balance for a wallet address
 */
export async function getBalance(walletAddress: string): Promise<number> {
  if (!isValidWalletAddress(walletAddress)) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      "Invalid wallet address",
      400
    );
  }

  try {
    const publicKey = new PublicKey(walletAddress);
    const balance = await withRetry(
      () => connection.getBalance(publicKey),
      {
        timeout: RPC_TIMEOUT,
        maxRetries: MAX_RETRIES,
        retryOn: (error) => {
          // Retry on network errors or RPC timeouts
          return error instanceof Error && 
            (error.message.includes('timeout') || error.message.includes('network'));
        },
      }
    );
    return balance / LAMPORTS_PER_SOL;
  } catch (error) {
    // For network/RPC errors, throw AppError
    // Caller can catch and handle gracefully (e.g., default to 0)
    throw new AppError(
      ErrorCode.EXTERNAL_SERVICE_ERROR,
      `Failed to get balance for wallet ${walletAddress}: ${error instanceof Error ? error.message : "Unknown error"}`,
      503
    );
  }
}

/**
 * Validate a Solana wallet address
 */
export function isValidWalletAddress(address: string): boolean {
  try {
    new PublicKey(address);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send SOL payment to a worker
 */
export async function sendPayment(
  toAddress: string,
  amountSol: number
): Promise<TransactionResult> {
  try {
    // Validate recipient address
    if (!isValidWalletAddress(toAddress)) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        "Invalid recipient wallet address",
        400
      );
    }

    const employerWallet = getEmployerWallet();
    if (!employerWallet) {
      throw new AppError(
        ErrorCode.EXTERNAL_SERVICE_ERROR,
        "Employer wallet not configured",
        503
      );
    }

    // Validate amount
    if (amountSol <= 0 || isNaN(amountSol)) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        "Invalid payment amount",
        400
      );
    }

    const toPublicKey = new PublicKey(toAddress);
    const lamports = Math.floor(amountSol * LAMPORTS_PER_SOL);

    // Check employer balance
    const balance = await connection.getBalance(employerWallet.publicKey);
    if (balance < lamports) {
      throw new AppError(
        ErrorCode.INSUFFICIENT_BALANCE,
        `Insufficient balance. Have ${balance / LAMPORTS_PER_SOL} SOL, need ${amountSol} SOL`,
        400
      );
    }

    // Create and send transaction
    const transaction = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: employerWallet.publicKey,
        toPubkey: toPublicKey,
        lamports,
      })
    );

    // Wrap transaction sending with retry logic
    const signature = await withRetry(
      () => sendAndConfirmTransaction(connection, transaction, [employerWallet], {
        commitment: "confirmed",
        maxRetries: 3,
      }),
      {
        timeout: RPC_TIMEOUT * 2, // Longer timeout for transactions
        maxRetries: MAX_RETRIES,
        retryOn: (error) => {
          // Retry on network errors or transaction failures (but not insufficient funds)
          if (error instanceof Error) {
            const msg = error.message.toLowerCase();
            return msg.includes('timeout') || 
                   msg.includes('network') || 
                   (msg.includes('transaction') && !msg.includes('insufficient'));
          }
          return false;
        },
      }
    );

    console.log(`Payment sent: ${amountSol} SOL to ${toAddress}, signature: ${signature}`);

    return {
      success: true,
      signature,
    };
  } catch (error) {
    // If it's already an AppError, preserve it but convert to TransactionResult format
    if (error instanceof AppError) {
      return {
        success: false,
        error: error.message,
      };
    }

    // For other errors, log and return formatted error
    const errorMessage = error instanceof Error ? error.message : "Unknown payment error";
    throw new AppError(
      ErrorCode.PAYMENT_FAILED,
      `Payment failed: ${errorMessage}`,
      500,
      { toAddress, amountSol }
    );
  }
}

/**
 * Get recent transactions for a wallet
 */
export async function getRecentTransactions(
  walletAddress: string,
  limit: number = 10
): Promise<Array<{
  signature: string;
  timestamp: number | null;
  status: string;
}>> {
  try {
    if (!isValidWalletAddress(walletAddress)) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        "Invalid wallet address",
        400
      );
    }

    if (limit <= 0 || limit > 100) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        "Limit must be between 1 and 100",
        400
      );
    }

    const publicKey = new PublicKey(walletAddress);
    const signatures = await withRetry(
      () => connection.getSignaturesForAddress(publicKey, { limit }),
      {
        timeout: RPC_TIMEOUT,
        maxRetries: MAX_RETRIES,
      }
    );

    return signatures.map((sig) => ({
      signature: sig.signature,
      timestamp: sig.blockTime ?? null,
      status: sig.err ? "failed" : "success",
    }));
  } catch (error) {
    // If it's a validation error, throw it
    if (error instanceof AppError && error.code === ErrorCode.VALIDATION_ERROR) {
      throw error;
    }

    // For other errors, throw AppError for proper error handling
    throw new AppError(
      ErrorCode.EXTERNAL_SERVICE_ERROR,
      `Failed to fetch transactions: ${error instanceof Error ? error.message : "Unknown error"}`,
      503
    );
  }
}

/**
 * Verify a transaction exists and is confirmed
 */
export async function verifyTransaction(signature: string): Promise<{
  confirmed: boolean;
  amount?: number;
  from?: string;
  to?: string;
}> {
  try {
    if (!signature || signature.trim().length < 64) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        "Invalid transaction signature format",
        400
      );
    }

    const tx = await withRetry(
      () => connection.getTransaction(signature, {
        maxSupportedTransactionVersion: 0,
      }),
      {
        timeout: RPC_TIMEOUT,
        maxRetries: MAX_RETRIES,
      }
    );

    if (!tx) {
      return { confirmed: false };
    }

    // Parse transfer details from transaction
    const accountKeys = tx.transaction.message.getAccountKeys();
    const instructions = tx.transaction.message.compiledInstructions;

    // Simple SOL transfer detection
    if (instructions.length > 0) {
      const preBalances = tx.meta?.preBalances || [];
      const postBalances = tx.meta?.postBalances || [];
      
      if (preBalances.length >= 2 && postBalances.length >= 2) {
        const amount = (preBalances[0] - postBalances[0]) / LAMPORTS_PER_SOL;
        
        return {
          confirmed: true,
          amount: Math.abs(amount),
          from: accountKeys.get(0)?.toBase58(),
          to: accountKeys.get(1)?.toBase58(),
        };
      }
    }

    return { confirmed: true };
  } catch (error) {
    // If it's a validation error, throw it
    if (error instanceof AppError && error.code === ErrorCode.VALIDATION_ERROR) {
      throw error;
    }

    // For RPC/network errors, log and return unconfirmed
    // This allows verification endpoint to return gracefully
    throw new AppError(
      ErrorCode.EXTERNAL_SERVICE_ERROR,
      `Failed to verify transaction: ${error instanceof Error ? error.message : "Unknown error"}`,
      503
    );
  }
}

/**
 * Get employer wallet public address
 */
export function getEmployerAddress(): string | null {
  const wallet = getEmployerWallet();
  return wallet ? wallet.publicKey.toBase58() : null;
}

/**
 * Get connection info
 */
export function getConnectionInfo(): {
  endpoint: string;
  network: string;
} {
  return {
    endpoint: RPC_ENDPOINT,
    network: isProduction ? "mainnet-beta" : "devnet",
  };
}
