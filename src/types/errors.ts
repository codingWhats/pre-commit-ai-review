export type AppError =
  | {
      readonly kind: "agent_error";
      readonly message: string;
      readonly agent: string;
      readonly exitCode: number;
    }
  | { readonly kind: "git_error"; readonly message: string }
  | { readonly kind: "config_error"; readonly message: string };

export function agentError(message: string, agent: string, exitCode: number): AppError {
  return { kind: "agent_error", message, agent, exitCode };
}

export function gitError(message: string): AppError {
  return { kind: "git_error", message };
}

export function configError(message: string): AppError {
  return { kind: "config_error", message };
}
