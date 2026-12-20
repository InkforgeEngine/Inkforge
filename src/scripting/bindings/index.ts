import { bindingDocs, type LuaBindingDocs } from 'webluabridge';
import clockBindings, { ClockBindings } from './clock';
import guiBindings, { GuiBindings } from './gui';

export const customBindings = [clockBindings, guiBindings];

export function getEngineBindingDocs(): LuaBindingDocs[] {
  return [ClockBindings, GuiBindings].map((binding) => bindingDocs(binding));
}
