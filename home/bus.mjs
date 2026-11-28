// In-process event bus: wakes blocked aim_wait calls the moment something arrives for an agent.
import {EventEmitter} from 'node:events';export const bus=new EventEmitter();bus.setMaxListeners(100);
