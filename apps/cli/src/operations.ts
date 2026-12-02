import { HcpError } from "./errors.js";
import type {
  ApplyInput,
  DiscoverInput,
  ExportPackageInput,
  ExportPackageResult,
  HarnessService,
  ImportPackageInput,
  ImportPackageResult,
  InspectPackageResult,
  Operation,
  PlanInput,
  ReadInput,
  ResumeInput,
  ResumePlan,
  SessionDocument,
  TransferPlan,
  VerificationResult,
} from "./types.js";

export async function listPlugins(service: HarnessService) {
  return service.listPlugins();
}

export async function discoverSessions(service: HarnessService, input: DiscoverInput) {
  if (!input.plugin) throw new HcpError("INVALID_ARGUMENT", "--plugin is required");
  return service.discover(input);
}

export async function readSession(service: HarnessService, input: ReadInput): Promise<SessionDocument> {
  if (!input.plugin) throw new HcpError("INVALID_ARGUMENT", "--plugin is required");
  if (!input.session) throw new HcpError("INVALID_ARGUMENT", "--session is required");
  return service.read(input);
}

export async function createPlan(service: HarnessService, input: PlanInput): Promise<TransferPlan> {
  if (!input.source) throw new HcpError("INVALID_ARGUMENT", "--source is required");
  if (!input.target) throw new HcpError("INVALID_ARGUMENT", "--target is required");
  if (!input.input) throw new HcpError("INVALID_ARGUMENT", "--input is required");
  return service.plan(input);
}

export async function applyPlan(service: HarnessService, input: ApplyInput): Promise<Operation> {
  if (!input.plan) throw new HcpError("INVALID_ARGUMENT", "--plan is required");
  const dryRun = Boolean(input.dryRun);
  if (!dryRun && input.yes !== true) {
    throw new HcpError("CONFIRMATION_REQUIRED", "Apply requires --yes or interactive confirmation", {
      details: { planId: input.plan.id },
    });
  }
  return service.apply({ plan: input.plan, dryRun });
}

export async function getStatus(service: HarnessService, operationId: string): Promise<Operation> {
  if (!operationId) throw new HcpError("INVALID_ARGUMENT", "operationId is required");
  return service.status(operationId);
}

export async function verifyOperation(
  service: HarnessService,
  operationId: string,
): Promise<VerificationResult> {
  if (!operationId) throw new HcpError("INVALID_ARGUMENT", "operationId is required");
  const result = await service.verify(operationId);
  if (!result.ok) {
    throw new HcpError("VERIFICATION_FAILED", `Verification failed for operation ${operationId}`, {
      details: { verification: result as unknown as Record<string, unknown> },
      retryable: true,
    });
  }
  return result;
}

export async function rollbackOperation(
  service: HarnessService,
  operationId: string,
  options: { yes?: boolean } = {},
): Promise<Operation> {
  if (!operationId) throw new HcpError("INVALID_ARGUMENT", "operationId is required");
  if (options.yes !== true) {
    throw new HcpError("CONFIRMATION_REQUIRED", "Rollback requires --yes or interactive confirmation", {
      details: { operationId },
    });
  }
  return service.rollback(operationId);
}

export async function resumeOperation(
  service: HarnessService,
  input: ResumeInput,
): Promise<ResumePlan> {
  if (!input.operationId) throw new HcpError("INVALID_ARGUMENT", "operationId is required");
  if (input.mode && input.mode !== "native" && input.mode !== "handoff") {
    throw new HcpError("INVALID_ARGUMENT", "--mode must be native or handoff");
  }
  return service.resume(input);
}

export async function cancelOperation(service: HarnessService, operationId: string): Promise<Operation> {
  if (!operationId) throw new HcpError("INVALID_ARGUMENT", "operationId is required");
  return service.cancel(operationId);
}

export async function resolveOperation(service: HarnessService, operationId: string): Promise<Operation> {
  if (!operationId) throw new HcpError("INVALID_ARGUMENT", "operationId is required");
  if (!service.resolve) throw new HcpError("CAPABILITY_UNAVAILABLE", "The active service does not support commit reconciliation");
  return service.resolve(operationId);
}

export async function exportPackage(service: HarnessService, input: ExportPackageInput): Promise<ExportPackageResult> {
  if (!input.plugin || !input.session || !input.output) {
    throw new HcpError("INVALID_ARGUMENT", "export requires --plugin, --session and --out");
  }
  if (!service.exportPackage) throw new HcpError("CAPABILITY_UNAVAILABLE", "The active service does not support package export");
  return service.exportPackage(input);
}

export async function inspectPackage(service: HarnessService, packagePath: string): Promise<InspectPackageResult> {
  if (!packagePath) throw new HcpError("INVALID_ARGUMENT", "inspect requires a package path");
  if (!service.inspectPackage) throw new HcpError("CAPABILITY_UNAVAILABLE", "The active service does not support package inspection");
  return service.inspectPackage(packagePath);
}

export async function importPackage(service: HarnessService, input: ImportPackageInput): Promise<ImportPackageResult> {
  if (!input.packagePath || !input.target) throw new HcpError("INVALID_ARGUMENT", "import requires a package path and --target");
  if (!input.dryRun && input.yes !== true) {
    throw new HcpError("CONFIRMATION_REQUIRED", "Import requires --yes or interactive confirmation", {
      details: { packagePath: input.packagePath, target: input.target },
    });
  }
  if (!service.importPackage) throw new HcpError("CAPABILITY_UNAVAILABLE", "The active service does not support package import");
  return service.importPackage(input);
}
