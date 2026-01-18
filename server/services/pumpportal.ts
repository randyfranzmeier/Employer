import type { CreatorRewardsInfo } from "@shared/schema";
import { apiCall, fetchWithRetry } from "../utils/api-wrapper";
import { AppError, ErrorCode } from "../utils/errors";

// PumpPortal Creator Fee API integration
// https://pumpportal.fun/creator-fee/

const PUMPPORTAL_API_BASE = "https://pumpportal.fun/api";
const API_TIMEOUT = 10000; // 10 seconds

/**
 * Fetch creator rewards balance from PumpPortal
 * Note: This is a simulated implementation as PumpPortal's actual API
 * may differ. Adjust endpoints based on their actual documentation.
 */
export async function getCreatorRewards(
  walletAddress: string
): Promise<CreatorRewardsInfo | null> {
  try {
    const data = await apiCall<{
      balance?: number;
      claimable?: number;
    }>(
      `${PUMPPORTAL_API_BASE}/creator-rewards/${encodeURIComponent(walletAddress)}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
        },
      },
      {
        timeout: API_TIMEOUT,
        maxRetries: 2,
        retryOn: (error) => {
          // Retry on network errors or 5xx status codes
          return error instanceof Error && 
            (error.message.includes('timeout') || error.message.includes('500'));
        },
      }
    );

    return {
      walletAddress,
      balanceSol: data?.balance || 0,
      claimableRewards: data?.claimable || 0,
      lastUpdated: new Date(),
    };
  } catch (error) {
    // If API doesn't exist or returns error, return mock data for development
    if (process.env.NODE_ENV === 'development') {
      console.warn(`PumpPortal API error: ${error instanceof Error ? error.message : 'Unknown error'}, using simulated data`);
      return getSimulatedRewards(walletAddress);
    }
    
    // In production, throw the error
    throw new AppError(
      ErrorCode.EXTERNAL_SERVICE_ERROR,
      `Failed to fetch creator rewards: ${error instanceof Error ? error.message : 'Unknown error'}`,
      503
    );
  }
}

/**
 * Claim creator rewards from PumpPortal
 */
export async function claimCreatorRewards(
  walletAddress: string
): Promise<{
  success: boolean;
  transactionSignature?: string;
  amountClaimed?: number;
  error?: string;
}> {
  try {
    // Note: Claiming typically requires wallet signing on the frontend
    // This endpoint would initiate the claim process
    const data = await apiCall<{
      signature?: string;
      amount?: number;
    }>(
      `${PUMPPORTAL_API_BASE}/creator-rewards/claim`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ walletAddress }),
      },
      {
        timeout: API_TIMEOUT,
        maxRetries: 2,
      }
    );

    return {
      success: true,
      transactionSignature: data?.signature,
      amountClaimed: data?.amount,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error("Claim rewards error:", errorMessage);
    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Get simulated rewards for development/testing
 * Replace with real API integration in production
 */
function getSimulatedRewards(walletAddress: string): CreatorRewardsInfo {
  // Simulate some rewards based on wallet address hash
  const hash = walletAddress.split("").reduce((acc, char) => acc + char.charCodeAt(0), 0);
  const simulatedBalance = ((hash % 1000) / 100).toFixed(2);
  const simulatedClaimable = ((hash % 500) / 100).toFixed(2);

  return {
    walletAddress,
    balanceSol: parseFloat(simulatedBalance),
    claimableRewards: parseFloat(simulatedClaimable),
    lastUpdated: new Date(),
  };
}

/**
 * Check if PumpPortal API is available
 */
export async function checkPumpPortalHealth(): Promise<boolean> {
  try {
    const response = await fetchWithRetry(
      `${PUMPPORTAL_API_BASE}/health`,
      {
        method: "GET",
      },
      {
        timeout: 5000,
        maxRetries: 1,
      }
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Get token info from PumpPortal
 */
export async function getTokenInfo(tokenMint: string): Promise<{
  name: string;
  symbol: string;
  totalSupply: number;
  holders: number;
} | null> {
  try {
    return await apiCall<{
      name: string;
      symbol: string;
      totalSupply: number;
      holders: number;
    }>(
      `${PUMPPORTAL_API_BASE}/token/${encodeURIComponent(tokenMint)}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
        },
      },
      {
        timeout: API_TIMEOUT,
        maxRetries: 2,
      }
    );
  } catch (error) {
    console.error("Token info error:", error);
    return null;
  }
}
