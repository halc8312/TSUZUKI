import { EventEmitter } from 'node:events';
export interface BusEvent { id?: string; type: string; at: number; body: any }
export class Bus {
  private em = new EventEmitter();
  constructor() { this.em.setMaxListeners(50); }
  publish(caseId: string | null, ev: BusEvent) { this.em.emit('ev', { caseId, ...ev }); }
  subscribe(fn: (e: BusEvent & { caseId: string | null }) => void): () => void {
    this.em.on('ev', fn);
    return () => this.em.off('ev', fn);
  }
}
