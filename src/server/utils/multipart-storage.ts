import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import type multer from 'multer';
import { IPA_TOO_LARGE_MESSAGE } from '../../shared/constants';

type StorageCallback = (
  error?: unknown,
  info?: Partial<Express.Multer.File>,
) => void;

/** Disk storage that releases Multer's pending write as soon as a file is limited. */
export function createLimitAwareDiskStorage(destination: string): multer.StorageEngine {
  fs.mkdirSync(destination, { recursive: true });

  return {
    _handleFile(_req: Request, file: Express.Multer.File, callback: StorageCallback) {
      let filename: string;
      try {
        filename = crypto.randomBytes(16).toString('hex');
      } catch (error) {
        callback(error);
        return;
      }

      const filePath = path.join(destination, filename);
      const output = fs.createWriteStream(filePath);
      const info = { destination, filename, path: filePath };
      let aborting = false;
      let completed = false;
      file.path = filePath;

      const detach = () => {
        file.stream.removeListener('error', onSourceError);
        file.stream.removeListener('limit', onLimit);
        output.removeListener('error', onOutputError);
        output.removeListener('finish', onFinish);
      };
      const finish = (error?: unknown, removePartial = false) => {
        if (completed) return;
        completed = true;
        detach();
        if (!removePartial) {
          callback(error, { ...info, size: output.bytesWritten });
          return;
        }
        fs.unlink(filePath, (unlinkError) => {
          if (!unlinkError || unlinkError.code === 'ENOENT') {
            callback(error);
            return;
          }
          callback(new AggregateError(
            error === undefined ? [unlinkError] : [error, unlinkError],
            'The upload failed, and SideLink could not delete the half file',
          ));
        });
      };
      const abort = (error: unknown, removePartial: boolean) => {
        if (aborting || completed) return;
        aborting = true;
        file.stream.unpipe(output);
        const afterClose = () => finish(error, removePartial);
        if (output.closed) {
          afterClose();
          return;
        }
        output.once('close', afterClose);
        output.destroy();
      };
      const onLimit = () => abort(
        Object.assign(new Error(IPA_TOO_LARGE_MESSAGE), { code: 'LIMIT_FILE_SIZE' }),
        false,
      );
      const onSourceError = (error: Error) => abort(error, true);
      const onOutputError = (error: Error) => abort(error, true);
      const onFinish = () => finish(undefined, false);

      file.stream.once('error', onSourceError);
      file.stream.once('limit', onLimit);
      output.once('error', onOutputError);
      output.once('finish', onFinish);
      file.stream.pipe(output);
    },

    _removeFile(_req: Request, file: Express.Multer.File, callback: (error: Error | null) => void) {
      const filePath = file.path;
      delete (file as Partial<Express.Multer.File>).destination;
      delete (file as Partial<Express.Multer.File>).filename;
      delete (file as Partial<Express.Multer.File>).path;
      fs.unlink(filePath, (error) => callback(error?.code === 'ENOENT' ? null : error));
    },
  };
}
