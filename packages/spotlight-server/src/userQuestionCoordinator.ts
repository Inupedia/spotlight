import type {
  SpotlightUserQuestionAnswerEntry,
  SpotlightUserQuestionAnswerRequest,
  SpotlightUserQuestionPrompt,
} from "@inupedia/spotlight-protocol";

export interface PendingUserQuestion {
  requestId: string;
  questions: SpotlightUserQuestionPrompt[];
  resolve: (answers: SpotlightUserQuestionAnswerEntry[]) => void;
  reject: (error: Error) => void;
}

export class UserQuestionCoordinator {
  readonly pending = new Map<string, PendingUserQuestion>();

  request(params: {
    requestId: string;
    questions: SpotlightUserQuestionPrompt[];
    signal?: AbortSignal;
    onWaiting: () => void;
  }): Promise<SpotlightUserQuestionAnswerEntry[]> {
    const { requestId, questions, signal, onWaiting } = params;
    return new Promise<SpotlightUserQuestionAnswerEntry[]>((resolve, reject) => {
      this.pending.set(requestId, {
        requestId,
        questions,
        resolve,
        reject,
      });
      onWaiting();
      const onAbort = () => {
        if (this.pending.delete(requestId)) {
          reject(new Error("User question cancelled"));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  answer(
    request: SpotlightUserQuestionAnswerRequest,
    onAnswered: (
      requestId: string,
      answers: SpotlightUserQuestionAnswerEntry[],
    ) => void,
  ): boolean {
    const entry =
      this.pending.get(request.requestId) ??
      (this.pending.size === 1 ? [...this.pending.values()][0] : undefined);
    if (!entry) return false;
    this.pending.delete(entry.requestId);
    const answers = Array.isArray(request.answers) ? request.answers : [];
    onAnswered(entry.requestId, answers);
    entry.resolve(answers);
    return true;
  }

  cancelAll(reason = "Run cancelled"): void {
    for (const q of this.pending.values()) {
      q.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
