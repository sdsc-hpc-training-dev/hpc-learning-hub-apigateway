import {
  ContentResource,
  EventEdition,
  Person,
  System,
  Tool,
  Topic,
  TrainingMaterial,
} from '../../database/entities/catalog.entity';
import { ResourceType } from '../../database/entities/persistence.enums';

export interface MaterialFilters {
  searchMode?: 'websearch' | 'phrase' | undefined;
  search?: string | undefined;
  terms?: string[] | undefined;
  topic?: string | undefined;
  tool?: string | undefined;
  system?: string | undefined;
  eventSeries?: string | undefined;
  eventEdition?: string | undefined;
  instructor?: string | undefined;
  resourceType?: ResourceType | undefined;
  date?: string | undefined;
  sort?: 'recommended' | 'title' | 'date_asc' | 'date_desc' | undefined;
  page: number;
  pageSize: number;
}

export interface MaterialRecord {
  material: TrainingMaterial;
  eventEditions: EventEdition[];
  seriesIds: string[];
  topics: Topic[];
  tools: Tool[];
  systems: System[];
  instructors: Person[];
  resources: ContentResource[];
}

export interface MaterialPageRecord {
  items: MaterialRecord[];
  total: number;
}
