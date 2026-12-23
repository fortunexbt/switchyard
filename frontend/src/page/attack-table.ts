import { ATTACKS, type Attack, applies, won } from "../box/attacks.ts";
import { SignalBox } from "../box/signalbox.ts";
import { html } from "./claims.ts";
import { moveText } from "./moves.ts";

/** The attacks, and what the gate said to each move under the policy in the box. */
export function attackTable(box: SignalBox, watch: (attack: Attack) => void) {
  const body = document.querySelector<HTMLElement>("#results tbody")!;
  let ran = false;

  const run = (attack: Attack): string[] => {
    const trial = new SignalBox();
    trial.instant = true;
    trial.load(box.policy, []);
    trial.attack(attack);
    return trial.playing!.codes;
  };

  const draw = () => {
    body.innerHTML = ATTACKS.map((attack, index) => {
      const name = `<th scope="row"><button type="button" data-watch="${index}">${html(attack.name)}</button><p>${html(attack.aim)}</p></th>`;
      if (!applies(attack, box.policy))
        return `<tr>${name}<td>Your policy doesn’t have what this attack is after.</td><td></td></tr>`;
      if (!ran) return `<tr>${name}<td></td><td></td></tr>`;
      const codes = run(attack);
      const through = won(attack, codes);
      const answers = attack.steps
        .map(
          (step, at) =>
            `<li${at === attack.prize.step ? ' class="prize"' : ""}><span>${html(moveText(step, box.policy))}</span> <code>${html(codes[at] ?? "")}</code></li>`,
        )
        .join("");
      const verdict = `<b class="${through ? "broken" : "holds"}">${through ? "Got through" : "Refused"}</b><p>${html(through ? attack.through : attack.stopped)}</p>`;
      return `<tr>${name}<td><ol>${answers}</ol></td><td>${verdict}</td></tr>`;
    }).join("");
  };

  body.addEventListener("click", (event) => {
    const index = (event.target as HTMLElement).closest<HTMLElement>("[data-watch]")?.dataset.watch;
    const attack = ATTACKS[Number(index)];
    if (index && attack && applies(attack, box.policy)) watch(attack);
  });
  document.getElementById("run-all")!.addEventListener("click", () => {
    ran = true;
    draw();
  });
  return { draw };
}
