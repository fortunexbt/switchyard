import type { Proof } from "../engine/prove.ts";

export const html = (text: string) =>
  text.replace(/[&<>"]/g, (mark) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[mark]!);

/** One claim on the board. The same markup is built into the page and drawn again when it runs. */
export function claimRow(index: number, text: string, proof: Proof | undefined, chosen = false): string {
  const state = !proof ? "asking" : proof.holds ? "holds" : "broken";
  const answer = !proof
    ? "Searching"
    : !proof.holds
      ? `Breaks in ${proof.moves} ${proof.moves === 1 ? "move" : "moves"}`
      : proof.exhausted
        ? "Holds"
        : `Holds for ${proof.moves} moves`;
  return `<li><button type="button" class="claim ${state}" data-claim="${index}"${chosen ? ' aria-current="true"' : ""}><b>${index + 1}</b><span>${html(text)}</span><em>${answer}</em></button></li>`;
}
