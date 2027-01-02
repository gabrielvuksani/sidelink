import { useToast } from '../components/Toast';
import { copyText } from '../lib/copy';

/** Copies, and says that it did, unless the page shows that itself. Where the browser cannot, it says what to do. */
export function useCopy() {
  const { toast } = useToast();
  return async (text: string, done: string | null, otherwise = 'This browser cannot copy here. Select the text and copy it yourself'): Promise<boolean> => {
    const isCopied = await copyText(text);
    if (!isCopied) toast('error', otherwise);
    else if (done) toast('success', done);
    return isCopied;
  };
}
