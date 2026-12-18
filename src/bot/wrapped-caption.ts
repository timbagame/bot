/** Shared by the private /start handler and the operator-triggered invitation. */
export function privateWrappedCaption(year: number): string {
  return [
    `<b>Your Timba Wrapped ${year}</b>`,
    "How many times did “one more flip” turn into ten?",
    "Relive the wins, the losses and the giveaways. We saved your title for the last card.",
    "<i>Only you see your recap. You choose what goes on your card.</i>",
  ].join("\n\n");
}
