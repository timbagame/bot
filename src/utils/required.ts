/** The value, or an error with this message when the value is null or undefined. */
export const required = <T>(value: T | null | undefined, message: string): T => {
  if (value == null) throw new Error(message);
  return value;
};
