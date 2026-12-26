import type { ModelRepresentation } from '../../../src/engine/representation';
import type { Descriptor, Ref } from '../../../src/resources/catalog';

export type AppearanceId = string;

/** Client-safe appearance closure delivered only in an active admission context. */
export type AppearanceSnapshot = {
  representation: ModelRepresentation;
  /** Exact non-engine model dependency roots referenced by the representation. */
  dependencies: Ref[];
  /** Exact client-visible descriptors required to render the representation. */
  client: Descriptor[];
};

export type RuntimeAppearanceResponse = {
  format: 1;
  appearanceId: AppearanceId;
} & AppearanceSnapshot;

export type AdminAppearanceSummary = {
  appearanceId: AppearanceId;
  origin: 'zone-default' | 'assignment';
  source?: Ref;
  updatedAt: number;
};
