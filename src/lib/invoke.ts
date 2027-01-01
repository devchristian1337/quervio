// Tauri's invoke for the commands that can start the Microsoft bridge, from a
// Microsoft tool or an Entra sign-in. The first one asks for the license terms
// of its components (src-tauri/src/terms.rs), then runs again once accepted.
import { invoke as tauri, type InvokeArgs } from "@tauri-apps/api/core";
import { type MicrosoftTerms, useComponents } from "@/stores/components";

const REQUIRED = "MICROSOFT_TERMS_REQUIRED: ";
// There is no other place to accept them: the next try asks again.
const DECLINED = "The terms of the Microsoft components were not accepted, so nothing was run. Try again to read them.";

export async function invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  try {
    return await tauri<T>(command, args);
  } catch (error) {
    // Refused before anything ran: asking again cannot repeat an operation.
    if (typeof error !== "string" || !error.startsWith(REQUIRED)) throw error;
    const terms = await tauri<MicrosoftTerms>("microsoft_terms");
    if (!terms.accepted) {
      if (!(await useComponents.getState().askTerms(terms))) throw DECLINED;
      await tauri("microsoft_terms_accept", { id: terms.id });
    }
    return tauri<T>(command, args);
  }
}
