/** An op that can't apply, with a message that says how to fix the call. */
export class Refusal extends Error {
  override readonly name = "Refusal"
}
