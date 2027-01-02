/** False when the browser cannot. It only copies over https and on the computer itself, so not on a page that was opened over home Wi-Fi. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
