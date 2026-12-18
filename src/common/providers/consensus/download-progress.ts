import { Injectable } from '@nestjs/common';
import ora, { type Ora } from 'ora';

import { BYTES_PER_MIB, SECOND_MS } from '../../config/env.validation.js';
import type { RestResponse } from '../base/rest-provider.js';

@Injectable()
export class DownloadProgress {
  private spinner: Ora;

  public show(name: string, resp: RestResponse): void {
    const totalContentLength = Number(resp.headers['content-length']);
    let downloaded = 0;
    let speed = '0.00';
    let downloadedMb = 0;
    const start = Date.now();
    const dataSize = Number((totalContentLength / BYTES_PER_MIB).toFixed(2));
    this.add(name, dataSize);

    resp.body.on('data', (chunk) => {
      downloaded += chunk.length;
      downloadedMb = Number(downloaded / BYTES_PER_MIB);
      speed = (downloadedMb / ((Date.now() - start) / SECOND_MS)).toFixed(2);
      this.spinner.text = `${name} | ${downloadedMb.toFixed(2)} MB / ${dataSize} MB | ${speed} MB/s`;
    });
    resp.body.on('end', () => this.spinner.succeed());
    resp.body.on('error', () => this.spinner.fail());
  }

  private add(name: string, size: number) {
    if (!this.spinner) {
      this.spinner = ora({
        text: `${name} | 0 MB / ${size} MB | 0.00 MB/s️`,
        spinner: 'dots',
      });
    }
    this.spinner.start();
  }
}
