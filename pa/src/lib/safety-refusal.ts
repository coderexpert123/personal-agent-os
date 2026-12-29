export const SAFETY_REFUSED_ERROR = 'The model declined this conversation under its safety rules. Choose another model, or Auto.';

export function isSafetyRefusal(output: string): boolean {
  const trimmed = output.trim();
  return trimmed.startsWith('API Error:') && trimmed.includes('safeguards flagged this message');
}

export function withoutResume(args: string[] | undefined): string[] | undefined {
  if (!args || args.length === 0) return args;
  const result: string[] = [];
  let i = 0;
  while (i < args.length) {
    if (args[i] === '--resume' && i + 1 < args.length) {
      // Skip --resume and its value
      i += 2;
    } else {
      result.push(args[i]);
      i += 1;
    }
  }
  return result.length > 0 ? result : [];
}