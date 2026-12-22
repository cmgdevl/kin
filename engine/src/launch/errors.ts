/** An error whose message is safe to show the caller, with its HTTP status. */
export class LaunchError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
