import { checkbox, confirm, input, select } from "@inquirer/prompts";
import {
  ErrorCode,
  ExitCode,
  FatalError,
  type InteractivePromptPort,
  type PromptChoice
} from "../../contracts/index.js";

export interface InquirerPromptOptions {
  readonly isTTY?: () => boolean;
}

export class InquirerPromptAdapter implements InteractivePromptPort {
  private readonly checkTty: () => boolean;

  constructor(options: InquirerPromptOptions = {}) {
    this.checkTty = options.isTTY ?? (() => Boolean(process.stdin.isTTY));
  }

  isInteractive(): boolean {
    return this.checkTty();
  }

  private assertInteractive(): void {
    if (!this.isInteractive()) {
      throw new FatalError(
        ErrorCode.ERR_NON_INTERACTIVE_TTY,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        "Interactive prompt requires a TTY terminal (process.stdin.isTTY is false)"
      );
    }
  }

  async confirm(options: { message: string; default?: boolean }): Promise<boolean> {
    this.assertInteractive();
    return confirm({
      message: options.message,
      ...(options.default !== undefined ? { default: options.default } : {})
    });
  }

  async select<T = string>(options: { message: string; choices: PromptChoice<T>[] }): Promise<T> {
    this.assertInteractive();
    return select<T>({
      message: options.message,
      choices: options.choices.map((c) => ({
        name: c.name,
        value: c.value,
        ...(c.description !== undefined ? { description: c.description } : {})
      }))
    });
  }

  async checkbox<T = string>(options: {
    message: string;
    choices: PromptChoice<T>[];
  }): Promise<T[]> {
    this.assertInteractive();
    return checkbox<T>({
      message: options.message,
      choices: options.choices.map((c) => ({
        name: c.name,
        value: c.value,
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(c.checked !== undefined ? { checked: c.checked } : {})
      }))
    });
  }

  async input(options: { message: string; default?: string }): Promise<string> {
    this.assertInteractive();
    return input({
      message: options.message,
      ...(options.default !== undefined ? { default: options.default } : {})
    });
  }
}
