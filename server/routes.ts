import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import bcrypt from "bcryptjs";
import {
  createTaskRequestSchema,
  submitProofRequestSchema,
  TaskStatus,
  SubmissionStatus,
  PaymentStatus,
} from "@shared/schema";
import { verifySubmission, generateTasks, analyzeBudget } from "./services/claude";
import { sendPayment, getBalance, getEmployerAddress, getConnectionInfo, verifyTransaction } from "./services/solana";
import { getCreatorRewards, claimCreatorRewards, checkPumpPortalHealth } from "./services/pumpportal";
import { asyncHandler, AppError, ErrorCode, createErrorResponse, logError } from "./utils/errors";
import { validateInput, validateUsername, validatePassword, validateWalletAddress, validateSolAmount, validateId, sanitizeString } from "./utils/validation";
import { rateLimit } from "./middleware/rate-limit";

// Maximum payment amount per transaction (in SOL)
const MAX_PAYMENT_AMOUNT_SOL = 10;

// Admin API key authentication middleware
function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  const apiKey = req.headers["x-api-key"] || req.headers["authorization"]?.replace("Bearer ", "");
  const adminKey = process.env.ADMIN_API_KEY;

  if (!adminKey) {
    console.warn("ADMIN_API_KEY not set - admin endpoints are disabled");
    return res.status(503).json({ error: "Admin API not configured" });
  }

  if (!apiKey || apiKey !== adminKey) {
    return res.status(401).json({ 
      error: "Unauthorized - invalid API key",
      code: ErrorCode.UNAUTHORIZED 
    });
  }

  next();
}

// Worker authentication middleware (basic check)
function requireWorkerAuth(req: Request, res: Response, next: NextFunction) {
  const workerId = req.body.workerId || req.params.workerId;
  if (!workerId) {
    return res.status(400).json({ error: "Worker ID required" });
  }
  next();
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // ============== Health & Status ==============

  app.get("/api/health", rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const employerAddress = getEmployerAddress();
    const connectionInfo = getConnectionInfo();
    const pumpPortalHealthy = await checkPumpPortalHealth();

    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      services: {
        claude: !!process.env.ANTHROPIC_API_KEY,
        solana: {
          configured: !!process.env.EMPLOYER_WALLET_PRIVATE_KEY,
          employerAddress,
          network: connectionInfo.network,
        },
        pumpPortal: pumpPortalHealthy,
        adminApi: !!process.env.ADMIN_API_KEY,
      },
    });
  }));

  // ============== Users/Workers ==============

  app.post("/api/users", rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const { username, password, walletAddress } = req.body;

    if (!username || !password) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "Username and password required", 400);
    }

    const sanitizedUsername = validateUsername(username);
    const validatedPassword = validatePassword(password);
    const sanitizedWalletAddress = walletAddress ? validateWalletAddress(walletAddress) : undefined;

    const existing = await storage.getUserByUsername(sanitizedUsername);
    if (existing) {
      throw new AppError(ErrorCode.CONFLICT, "Username already exists", 409);
    }

    // Hash password before storing
    const hashedPassword = await bcrypt.hash(validatedPassword, 10);
    const user = await storage.createUser({ 
      username: sanitizedUsername, 
      password: hashedPassword, 
      walletAddress: sanitizedWalletAddress 
    });

    // Never return password hash
    res.status(201).json({
      id: user.id,
      username: user.username,
      walletAddress: user.walletAddress,
    });
  }));

  // Worker login
  app.post("/api/users/login", rateLimit("auth"), asyncHandler(async (req: Request, res: Response) => {
    const { username, password } = req.body;

    if (!username || !password) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "Username and password required", 400);
    }

    const sanitizedUsername = sanitizeString(username.toLowerCase(), 30);
    const user = await storage.getUserByUsername(sanitizedUsername);
    if (!user) {
      // Use generic message to prevent username enumeration
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, "Invalid credentials", 401);
    }

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, "Invalid credentials", 401);
    }

    // Return user data without password
    res.json({
      id: user.id,
      username: user.username,
      walletAddress: user.walletAddress,
      totalEarnings: user.totalEarnings,
      tasksCompleted: user.tasksCompleted,
    });
  }));

  app.get("/api/users/:id", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const userId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "User ID");
    const user = await storage.getUser(userId);
    if (!user) {
      throw new AppError(ErrorCode.NOT_FOUND, "User not found", 404);
    }
    // Never return password
    res.json({
      id: user.id,
      username: user.username,
      walletAddress: user.walletAddress,
      totalEarnings: user.totalEarnings,
      tasksCompleted: user.tasksCompleted,
    });
  }));

  app.get("/api/users/:id/submissions", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const userId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "User ID");
    const submissions = await storage.getSubmissionsByWorker(userId);
    res.json(submissions);
  }));

  app.get("/api/users/:id/payments", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const userId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "User ID");
    const payments = await storage.getPaymentsByWorker(userId);
    res.json(payments);
  }));

  // ============== Tasks ==============

  app.get("/api/tasks", rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const tasks = await storage.getAllTasks();
    res.json(tasks);
  }));

  app.get("/api/tasks/open", rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const tasks = await storage.getOpenTasks();
    res.json(tasks);
  }));

  app.get("/api/tasks/:id", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const taskId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Task ID");
    const task = await storage.getTask(taskId);
    if (!task) {
      throw new AppError(ErrorCode.NOT_FOUND, "Task not found", 404);
    }
    res.json(task);
  }));

  app.get("/api/tasks/:id/submissions", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const taskId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Task ID");
    const submissions = await storage.getSubmissionsByTask(taskId);
    res.json(submissions);
  }));

  // Create task - Admin only (Claude as employer)
  app.post("/api/tasks", requireAdminAuth, rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const parsed = validateInput(createTaskRequestSchema, req.body, "Invalid task data");

    // Validate reward amount
    const rewardAmount = validateSolAmount(parsed.rewardSol, MAX_PAYMENT_AMOUNT_SOL);
    if (rewardAmount > MAX_PAYMENT_AMOUNT_SOL) {
      return res.status(400).json({
        error: `Reward exceeds maximum allowed (${MAX_PAYMENT_AMOUNT_SOL} SOL)`,
      });
    }

    const task = await storage.createTask({
      title: sanitizeString(parsed.title, 200),
      description: sanitizeString(parsed.description, 5000),
      taskType: parsed.taskType,
      rewardSol: parsed.rewardSol,
      verificationCriteria: sanitizeString(parsed.verificationCriteria, 2000),
      maxSubmissions: parsed.maxSubmissions,
      deadline: parsed.deadline ? new Date(parsed.deadline) : undefined,
    });

    res.status(201).json(task);
  }));

  // AI generates tasks based on project context - Admin only
  app.post("/api/tasks/generate", requireAdminAuth, rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const { projectContext, budgetSol, taskCount } = req.body;

    if (!projectContext || !budgetSol) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "projectContext and budgetSol required", 400);
    }

    const budget = validateSolAmount(budgetSol);
    const sanitizedContext = sanitizeString(projectContext, 5000);
    const count = Math.min(Math.max(parseInt(taskCount) || 5, 1), 20); // Limit to 1-20 tasks

    const generatedTasks = await generateTasks(
      sanitizedContext,
      budget,
      count
    );

    if (generatedTasks.length === 0) {
      throw new AppError(
        ErrorCode.EXTERNAL_SERVICE_ERROR,
        "Failed to generate tasks - check ANTHROPIC_API_KEY",
        500
      );
    }

    // Create tasks in storage with validation
    const createdTasks = [];
    for (const taskData of generatedTasks) {
      try {
        const reward = validateSolAmount(taskData.rewardSol, MAX_PAYMENT_AMOUNT_SOL);
        if (isNaN(reward) || reward <= 0 || reward > MAX_PAYMENT_AMOUNT_SOL) {
          continue; // Skip invalid tasks
        }
        const task = await storage.createTask({
          title: sanitizeString(taskData.title, 200),
          description: sanitizeString(taskData.description, 5000),
          taskType: taskData.taskType as "code" | "social" | "marketing" | "design" | "other",
          rewardSol: taskData.rewardSol,
          verificationCriteria: sanitizeString(taskData.verificationCriteria, 2000),
          maxSubmissions: 1,
          deadline: undefined,
        });
        createdTasks.push(task);
      } catch (error) {
        // Skip invalid tasks, log and continue
        logError(error, { taskData });
        continue;
      }
    }

    res.status(201).json({ generated: createdTasks.length, tasks: createdTasks });
  }));

  // Claim/assign task to worker
  app.post("/api/tasks/:id/claim", requireWorkerAuth, rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const { workerId } = req.body;
    if (!workerId) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "workerId required", 400);
    }

    const taskId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Task ID");
    const validatedWorkerId = validateId(workerId, "Worker ID");

    // Verify worker exists
    const worker = await storage.getUser(validatedWorkerId);
    if (!worker) {
      throw new AppError(ErrorCode.NOT_FOUND, "Worker not found", 404);
    }

    const task = await storage.getTask(taskId);
    if (!task) {
      throw new AppError(ErrorCode.NOT_FOUND, "Task not found", 404);
    }

    if (task.status !== TaskStatus.OPEN) {
      throw new AppError(ErrorCode.INVALID_STATE, "Task is not open for claiming", 400);
    }

    await storage.assignTask(taskId, validatedWorkerId);
    const updatedTask = await storage.getTask(taskId);

    res.json(updatedTask);
  }));

  // ============== Submissions ==============

  app.post("/api/submissions", requireWorkerAuth, rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const parsed = validateInput(submitProofRequestSchema, req.body, "Invalid submission data");

    const taskId = validateId(parsed.taskId, "Task ID");
    const workerId = validateId(parsed.workerId, "Worker ID");

    // Verify worker exists
    const worker = await storage.getUser(workerId);
    if (!worker) {
      throw new AppError(ErrorCode.NOT_FOUND, "Worker not found", 404);
    }

    const task = await storage.getTask(taskId);
    if (!task) {
      throw new AppError(ErrorCode.NOT_FOUND, "Task not found", 404);
    }

    if (task.status === TaskStatus.COMPLETED || task.status === TaskStatus.CANCELLED) {
      throw new AppError(ErrorCode.INVALID_STATE, "Task is closed", 400);
    }

    // Check if max submissions reached
    if (task.maxSubmissions && (task.currentSubmissions || 0) >= task.maxSubmissions) {
      throw new AppError(ErrorCode.INVALID_STATE, "Maximum submissions reached for this task", 400);
    }

    // Sanitize proof data (but preserve base64 for images)
    const sanitizedProofData = parsed.proofType === "image" 
      ? parsed.proofData 
      : sanitizeString(parsed.proofData, 50000);

    const submission = await storage.createSubmission({
      taskId,
      workerId,
      proofType: parsed.proofType,
      proofData: sanitizedProofData,
      proofDescription: parsed.proofDescription ? sanitizeString(parsed.proofDescription, 1000) : undefined,
    });

    await storage.incrementTaskSubmissions(task.id);

    res.status(201).json(submission);
  }));

  app.get("/api/submissions/:id", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const submissionId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Submission ID");
    const submission = await storage.getSubmission(submissionId);
    if (!submission) {
      throw new AppError(ErrorCode.NOT_FOUND, "Submission not found", 404);
    }
    res.json(submission);
  }));

  app.get("/api/submissions/pending", requireAdminAuth, rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const submissions = await storage.getPendingSubmissions();
    res.json(submissions);
  }));

  // ============== Verification - Admin Only ==============

  // Verify a submission using Claude
  app.post("/api/submissions/:id/verify", requireAdminAuth, rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const submissionId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Submission ID");
    const submission = await storage.getSubmission(submissionId);
    if (!submission) {
      throw new AppError(ErrorCode.NOT_FOUND, "Submission not found", 404);
    }

    if (submission.status !== SubmissionStatus.PENDING) {
      throw new AppError(ErrorCode.INVALID_STATE, "Submission already verified", 400);
    }

    const task = await storage.getTask(submission.taskId);
    if (!task) {
      throw new AppError(ErrorCode.NOT_FOUND, "Task not found", 404);
    }

    // Call Claude for verification (now throws AppError on failure)
    const result = await verifySubmission(
      task,
      submission.proofType,
      submission.proofData,
      submission.proofDescription || undefined
    );

    // Check if verification actually succeeded (not just returned false)
    if (result.reasoning.startsWith("Verification failed:")) {
      return res.status(500).json({
        error: "Verification service error",
        details: result.reasoning,
      });
    }

    // Update submission status
    const newStatus = result.approved ? SubmissionStatus.APPROVED : SubmissionStatus.REJECTED;
    await storage.updateSubmissionStatus(
      submission.id,
      newStatus,
      result.reasoning,
      result.score.toString()
    );

    // If approved, create payment
    if (result.approved) {
      const worker = await storage.getUser(submission.workerId);
      if (worker?.walletAddress) {
        await storage.createPayment({
          submissionId: submission.id,
          taskId: task.id,
          workerId: submission.workerId,
          walletAddress: worker.walletAddress,
          amountSol: task.rewardSol,
        });
      }

      // Update task status
      await storage.updateTaskStatus(task.id, TaskStatus.COMPLETED);
    }

    const updatedSubmission = await storage.getSubmission(submission.id);

    res.json({
      submission: updatedSubmission,
      verification: result,
    });
  }));

  // Batch verify all pending submissions - Admin only
  app.post("/api/verify/batch", requireAdminAuth, rateLimit("write"), asyncHandler(async (_req: Request, res: Response) => {
    const pendingSubmissions = await storage.getPendingSubmissions();
    const results = [];

    for (const submission of pendingSubmissions) {
      try {
        const task = await storage.getTask(submission.taskId);
        if (!task) {
          results.push({
            submissionId: submission.id,
            error: "Task not found",
          });
          continue;
        }

        const result = await verifySubmission(
          task,
          submission.proofType,
          submission.proofData,
          submission.proofDescription || undefined
        );

         // Skip if verification service failed
         if (result.reasoning.startsWith("Verification failed:")) {
          results.push({
            submissionId: submission.id,
            error: "Verification service error",
          });
          continue;
        }

        const newStatus = result.approved ? SubmissionStatus.APPROVED : SubmissionStatus.REJECTED;
        await storage.updateSubmissionStatus(
          submission.id,
          newStatus,
          result.reasoning,
          result.score.toString()
        );

        if (result.approved) {
          const worker = await storage.getUser(submission.workerId);
          if (worker?.walletAddress) {
            await storage.createPayment({
              submissionId: submission.id,
              taskId: task.id,
              workerId: submission.workerId,
              walletAddress: worker.walletAddress,
              amountSol: task.rewardSol,
            });
          }
          await storage.updateTaskStatus(task.id, TaskStatus.COMPLETED);
        }

        results.push({
          submissionId: submission.id,
          approved: result.approved,
          score: result.score,
        });
      } catch (error) {
        // Log error but continue processing other submissions
        logError(error, { submissionId: submission.id });
        results.push({
          submissionId: submission.id,
          error: error instanceof AppError ? error.message : "Verification failed",
        });
      }
    }

    res.json({ processed: results.length, results });
  }));

  // ============== Payments - Admin Only ==============

  app.get("/api/payments", requireAdminAuth, rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const payments = await storage.getPendingPayments();
    res.json(payments);
  }));

  app.get("/api/payments/:id", requireAdminAuth, rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const paymentId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Payment ID");
    const payment = await storage.getPayment(paymentId);
    if (!payment) {
      throw new AppError(ErrorCode.NOT_FOUND, "Payment not found", 404);
    }
    res.json(payment);
  }));

  // Process a pending payment - Admin only
  app.post("/api/payments/:id/process", requireAdminAuth, rateLimit("payment"), asyncHandler(async (req: Request, res: Response) => {
    const paymentId = validateId(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, "Payment ID");
    const payment = await storage.getPayment(paymentId);
    if (!payment) {
      throw new AppError(ErrorCode.NOT_FOUND, "Payment not found", 404);
    }

    if (payment.status !== PaymentStatus.PENDING) {
      throw new AppError(ErrorCode.INVALID_STATE, "Payment already processed", 400);
    }

    // Validate payment amount
    const amount = validateSolAmount(payment.amountSol, MAX_PAYMENT_AMOUNT_SOL);

    // Validate payment amount
    if (isNaN(amount) || amount <= 0) {
      return res.status(400).json({ error: "Invalid payment amount" });
    }

    if (amount > MAX_PAYMENT_AMOUNT_SOL) {
      return res.status(400).json({
        error: `Payment amount exceeds maximum (${MAX_PAYMENT_AMOUNT_SOL} SOL)`,
      });
    }

    // Validate wallet address
    try {
      validateWalletAddress(payment.walletAddress);
    } catch (error) {
      await storage.updatePaymentStatus(
        payment.id,
        PaymentStatus.FAILED,
        undefined,
        "Invalid wallet address"
      );
      throw new AppError(ErrorCode.VALIDATION_ERROR, "Invalid wallet address", 400);
    }

    // Update to processing to prevent double processing
    await storage.updatePaymentStatus(payment.id, PaymentStatus.PROCESSING);

    try {
      // Send SOL transaction
      const result = await sendPayment(payment.walletAddress, amount);

      if (result.success && result.signature) {
        // Verify transaction was confirmed
        const txVerification = await verifyTransaction(result.signature);
        if (!txVerification.confirmed) {
          await storage.updatePaymentStatus(
            payment.id,
            PaymentStatus.FAILED,
            undefined,
            "Transaction not confirmed"
          );
          throw new AppError(ErrorCode.PAYMENT_FAILED, "Transaction not confirmed", 500);
        }

        await storage.updatePaymentStatus(
          payment.id,
          PaymentStatus.COMPLETED,
          result.signature
        );
        await storage.updateUserEarnings(payment.workerId, payment.amountSol);
        await storage.addToPaidOut(payment.amountSol);

        const updatedPayment = await storage.getPayment(payment.id);
        res.json({
          success: true,
          signature: result.signature,
          payment: updatedPayment,
        });
      } else {
        await storage.updatePaymentStatus(
          payment.id,
          PaymentStatus.FAILED,
          undefined,
          result.error || "Payment failed"
        );

        const updatedPayment = await storage.getPayment(payment.id);
        throw new AppError(
          ErrorCode.PAYMENT_FAILED,
          result.error || "Payment failed",
          500,
          { payment: updatedPayment }
        );
      }
    } catch (error) {
      // If it's already an AppError, rethrow it
      if (error instanceof AppError) {
        throw error;
      }
      
      // Otherwise, wrap and throw
      logError(error, { paymentId: payment.id });
      await storage.updatePaymentStatus(
        payment.id,
        PaymentStatus.FAILED,
        undefined,
        error instanceof Error ? error.message : "Unknown error"
      );
      throw new AppError(ErrorCode.PAYMENT_FAILED, "Payment processing failed", 500);
    }
  }));

  // Process all pending payments - Admin only
  app.post("/api/payments/process-all", requireAdminAuth, rateLimit("payment"), asyncHandler(async (_req: Request, res: Response) => {
    const pendingPayments = await storage.getPendingPayments();
    const results = [];

    for (const payment of pendingPayments) {
      try {
        // Validate payment amount
        let amount: number;
        try {
          amount = validateSolAmount(payment.amountSol, MAX_PAYMENT_AMOUNT_SOL);
        } catch (error) {
          await storage.updatePaymentStatus(
            payment.id,
            PaymentStatus.FAILED,
            undefined,
            "Invalid payment amount"
          );
          results.push({
            paymentId: payment.id,
            success: false,
            error: "Invalid payment amount",
          });
          continue;
        }

        // Validate wallet address
        try {
          validateWalletAddress(payment.walletAddress);
        } catch (error) {
          await storage.updatePaymentStatus(
            payment.id,
            PaymentStatus.FAILED,
            undefined,
            "Invalid wallet address"
          );
          results.push({
            paymentId: payment.id,
            success: false,
            error: "Invalid wallet address",
          });
          continue;
        }

        await storage.updatePaymentStatus(payment.id, PaymentStatus.PROCESSING);

        const result = await sendPayment(payment.walletAddress, amount);

        if (result.success && result.signature) {
          await storage.updatePaymentStatus(
            payment.id,
            PaymentStatus.COMPLETED,
            result.signature
          );
          await storage.updateUserEarnings(payment.workerId, payment.amountSol);
          await storage.addToPaidOut(payment.amountSol);
        } else {
          await storage.updatePaymentStatus(
            payment.id,
            PaymentStatus.FAILED,
            undefined,
            result.error || "Payment failed"
          );
        }

        results.push({
          paymentId: payment.id,
          success: result.success,
          signature: result.signature,
          error: result.error,
        });
      } catch (error) {
        // Log error but continue processing other payments
        logError(error, { paymentId: payment.id });
        await storage.updatePaymentStatus(
          payment.id,
          PaymentStatus.FAILED,
          undefined,
          error instanceof Error ? error.message : "Unknown error"
        );
        results.push({
          paymentId: payment.id,
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }

    res.json({ processed: results.length, results });
  }));

  // Verify a transaction - Public endpoint
  app.get("/api/payments/verify/:signature", rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const signatureParam = Array.isArray(req.params.signature) ? req.params.signature[0] : req.params.signature;
    const signature = signatureParam.trim();
    if (!signature || signature.length < 64) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "Invalid transaction signature format", 400);
    }
    
    const result = await verifyTransaction(signature);
    res.json(result);
  }));

  // ============== Budget / Creator Rewards - Admin Only ==============

  app.get("/api/budget", requireAdminAuth, rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const budget = await storage.getBudget();
    const employerAddress = getEmployerAddress();
    let solanaBalance = 0;

    if (employerAddress) {
      try {
        solanaBalance = await getBalance(employerAddress);
      } catch (error) {
        // If it's a validation error, throw it
        if (error instanceof AppError && error.code === ErrorCode.VALIDATION_ERROR) {
          throw error;
        }
        // For network/RPC errors, default to 0 for graceful degradation
        logError(error, { context: "getBalance for budget endpoint" });
        solanaBalance = 0;
      }
    }

    res.json({
      budget,
      solanaBalance,
      employerAddress,
    });
  }));

  app.get("/api/budget/creator-rewards", requireAdminAuth, rateLimit("read"), asyncHandler(async (req: Request, res: Response) => {
    const walletAddress = (req.query.wallet as string) || getEmployerAddress();
    if (!walletAddress) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "Wallet address required", 400);
    }

    const validatedAddress = validateWalletAddress(walletAddress);
    const rewards = await getCreatorRewards(validatedAddress);
    
    if (!rewards) {
      throw new AppError(ErrorCode.EXTERNAL_SERVICE_ERROR, "Failed to get creator rewards", 503);
    }
    
    res.json(rewards);
  }));

  app.post("/api/budget/claim-rewards", requireAdminAuth, rateLimit("write"), asyncHandler(async (req: Request, res: Response) => {
    const walletAddress = req.body.wallet || getEmployerAddress();
    if (!walletAddress) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, "Wallet address required", 400);
    }

    const validatedAddress = validateWalletAddress(walletAddress);
    const result = await claimCreatorRewards(validatedAddress);

    if (result.success && result.amountClaimed) {
      // Get current balance and add claimed amount
      const currentBudget = await storage.getBudget();
      const currentBalance = parseFloat(currentBudget?.balanceSol || "0");
      const newBalance = currentBalance + result.amountClaimed;
      await storage.updateBudget(newBalance.toString(), validatedAddress);
    }

    res.json(result);
  }));

  app.get("/api/budget/analyze", requireAdminAuth, rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const budget = await storage.getBudget();
    const pendingPayments = await storage.getPendingPayments();
    const allTasks = await storage.getAllTasks();
    const completedTasks = allTasks.filter((t) => t.status === TaskStatus.COMPLETED);

    const pendingTotal = pendingPayments.reduce(
      (sum, p) => sum + parseFloat(p.amountSol),
      0
    );

    const analysis = await analyzeBudget(
      parseFloat(budget?.balanceSol || "0"),
      pendingTotal,
      completedTasks.length
    );

    res.json(analysis);
  }));

  // ============== Stats - Public ==============

  app.get("/api/stats", rateLimit("read"), asyncHandler(async (_req: Request, res: Response) => {
    const allTasks = await storage.getAllTasks();
    const allUsers = await storage.getAllUsers();

    const openTasks = allTasks.filter((t) => t.status === TaskStatus.OPEN);
    const completedTasks = allTasks.filter((t) => t.status === TaskStatus.COMPLETED);

    const totalRewards = allTasks.reduce(
      (sum, t) => sum + parseFloat(t.rewardSol),
      0
    );

    res.json({
      tasks: {
        total: allTasks.length,
        open: openTasks.length,
        completed: completedTasks.length,
        totalRewards: totalRewards.toFixed(4),
      },
      workers: {
        total: allUsers.length,
      },
    });
  }));

  // Global error handler for async routes
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logError(err);
    const errorResponse = createErrorResponse(err);
    const statusCode = err instanceof AppError ? err.statusCode : 500;
    
    res.status(statusCode).json(errorResponse);
  });

  return httpServer;
}
