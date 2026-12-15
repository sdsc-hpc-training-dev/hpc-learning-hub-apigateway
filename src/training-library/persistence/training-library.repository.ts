import { Injectable } from '@nestjs/common';
import { DataSource, In, SelectQueryBuilder } from 'typeorm';
import {
  EventMaterial,
  MaterialInstructor,
  MaterialResource,
  MaterialSystem,
  MaterialTool,
  MaterialTopic,
} from '../../database/entities/catalog-relationship.entity';
import {
  ContentResource,
  EventEdition,
  EventSeries,
  System,
  Tool,
  Topic,
  TrainingMaterial,
} from '../../database/entities/catalog.entity';
import { ActiveSnapshotQuery } from './active-snapshot.query';
import {
  RESOURCE_TIER_SQL,
  COMPLETENESS_SQL,
  LATEST_EVENT_DATE_SQL,
  METADATA_COMPLETENESS_SQL,
} from './material-ranking';
import {
  MaterialFilters,
  MaterialPageRecord,
  MaterialRecord,
} from './training-library.records';

@Injectable()
export class TrainingLibraryRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activeSnapshot: ActiveSnapshotQuery,
  ) {}

  async findMaterials(filters: MaterialFilters): Promise<MaterialPageRecord> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return { items: [], total: 0 };

    const query = this.dataSource
      .getRepository(TrainingMaterial)
      .createQueryBuilder('material')
      .where('material.snapshotId = :snapshotId', { snapshotId });

    this.applyFilters(query, filters, snapshotId);
    this.applyRanking(query, filters);
    const [materials, total] = await query
      .skip((filters.page - 1) * filters.pageSize)
      .take(filters.pageSize)
      .getManyAndCount();

    return { items: await this.hydrate(materials, snapshotId), total };
  }

  private applyRanking(
    query: SelectQueryBuilder<TrainingMaterial>,
    filters: MaterialFilters,
  ): void {
    if (filters.sort === 'date_asc' || filters.sort === 'date_desc') {
      query
        .addSelect(LATEST_EVENT_DATE_SQL, 'latest_event_date')
        .orderBy(
          'latest_event_date',
          filters.sort === 'date_asc' ? 'ASC' : 'DESC',
          'NULLS LAST',
        );
    } else if (filters.sort !== 'title') {
      query
        .addSelect(RESOURCE_TIER_SQL, 'resource_tier')
        .orderBy('resource_tier', 'DESC');
      if (filters.search) {
        query
          .addSelect(
            filters.searchMode === 'phrase'
              ? `CASE WHEN lower(btrim(material.title)) = lower(:search) THEN 3 WHEN regexp_replace(material.title, '\\s+', ' ', 'g') ILIKE :searchPattern THEN 2 ELSE 1 END`
              : `GREATEST(ts_rank_cd(to_tsvector('simple', coalesce(material.title, '') || ' ' || coalesce(material.description, '')), websearch_to_tsquery('simple', :search)), 0.001)`,
            'search_relevance',
          )
          .addOrderBy('search_relevance', 'DESC');
      }
      if (filters.terms?.length) {
        const titleMatches = filters.terms
          .map(
            (_, index) =>
              `regexp_replace(coalesce(material.title, ''), '\\s+', ' ', 'g') ILIKE :term_${index}_pattern ESCAPE '\\'`,
          )
          .join(' AND ');
        const descriptionMatches = filters.terms
          .map(
            (_, index) =>
              `regexp_replace(coalesce(material.description, ''), '\\s+', ' ', 'g') ILIKE :term_${index}_pattern ESCAPE '\\'`,
          )
          .join(' AND ');
        query
          .addSelect(
            `CASE WHEN ${titleMatches} THEN 3 WHEN ${descriptionMatches} THEN 2 ELSE 1 END`,
            'search_relevance',
          )
          .addOrderBy('search_relevance', 'DESC');
      }
      query
        .addSelect(COMPLETENESS_SQL, 'content_completeness')
        .addOrderBy('content_completeness', 'DESC')
        .addSelect(LATEST_EVENT_DATE_SQL, 'latest_event_date')
        .addOrderBy('latest_event_date', 'DESC', 'NULLS LAST')
        .addSelect(METADATA_COMPLETENESS_SQL, 'metadata_completeness')
        .addOrderBy('metadata_completeness', 'DESC');
    }
    query
      .addSelect(
        `lower(coalesce(material.title, '')) COLLATE "C"`,
        'sort_title',
      )
      .addOrderBy('sort_title', 'ASC')
      .addOrderBy('material.id', 'ASC');
  }

  async findMaterialById(materialId: string): Promise<MaterialRecord | null> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return null;

    const material = await this.dataSource
      .getRepository(TrainingMaterial)
      .findOne({ where: { id: materialId, snapshotId } });
    if (!material) return null;

    return (await this.hydrate([material], snapshotId))[0] ?? null;
  }

  async findResourcesByMaterialId(
    materialId: string,
  ): Promise<ContentResource[] | null> {
    const record = await this.findMaterialById(materialId);
    return record?.resources ?? null;
  }

  async findTopics(): Promise<Topic[]> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return [];
    return this.dataSource.getRepository(Topic).find({
      where: { snapshotId },
      order: { name: 'ASC', id: 'ASC' },
    });
  }

  async findTools(): Promise<Tool[]> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return [];
    return this.dataSource.getRepository(Tool).find({
      where: { snapshotId },
      order: { name: 'ASC', id: 'ASC' },
    });
  }

  async findSystems(): Promise<System[]> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return [];
    return this.dataSource.getRepository(System).find({
      where: { snapshotId },
      order: { name: 'ASC', id: 'ASC' },
    });
  }

  async findEventSeries(): Promise<EventSeries[]> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return [];
    return this.dataSource.getRepository(EventSeries).find({
      where: { snapshotId },
      order: { name: 'ASC', id: 'ASC' },
    });
  }

  async findEventSeriesById(seriesId: string): Promise<EventSeries | null> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return null;

    return this.dataSource
      .getRepository(EventSeries)
      .findOne({ where: { id: seriesId, snapshotId } });
  }

  async findEventEditions(): Promise<EventEdition[]> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return [];
    return this.dataSource.getRepository(EventEdition).find({
      where: { snapshotId },
      order: { startAt: 'DESC', title: 'ASC', id: 'ASC' },
    });
  }

  async findEventEditionById(eventId: string): Promise<EventEdition | null> {
    const snapshotId = await this.activeSnapshot.findId();
    if (!snapshotId) return null;
    return this.dataSource
      .getRepository(EventEdition)
      .findOne({ where: { id: eventId, snapshotId } });
  }

  private applyFilters(
    query: SelectQueryBuilder<TrainingMaterial>,
    filters: MaterialFilters,
    snapshotId: string,
  ): void {
    if (filters.search) {
      query.andWhere(
        filters.searchMode === 'phrase'
          ? `(regexp_replace(coalesce(material.title, ''), '\\s+', ' ', 'g') ILIKE :searchPattern OR regexp_replace(coalesce(material.description, ''), '\\s+', ' ', 'g') ILIKE :searchPattern OR ${this.legacyMetadataSearch('ILIKE :searchPattern')})`
          : `(to_tsvector('simple', coalesce(material.title, '') || ' ' || coalesce(material.description, '')) @@ websearch_to_tsquery('simple', :search) OR ${this.legacyMetadataSearch("@@ websearch_to_tsquery('simple', :search)")})`,
        {
          search: filters.search,
          searchPattern: `%${filters.search.replace(/\s+/g, ' ').replace(/[\\%_]/g, '\\$&')}%`,
        },
      );
    }
    this.addTermFilters(query, filters.terms, snapshotId);
    if (filters.date) {
      query.andWhere(
        `EXISTS (SELECT 1 FROM event_materials em JOIN event_editions event ON event.id = em.event_edition_id WHERE em.material_id = material.id AND em.snapshot_id = :snapshotId AND event.snapshot_id = :snapshotId AND CAST(event.start_at AT TIME ZONE 'UTC' AS date) = CAST(:date AS date))`,
        { date: filters.date },
      );
    }
    this.applyRelationshipFilters(query, filters, snapshotId);
  }

  private legacyMetadataSearch(operator: string): string {
    const match = (column: string) =>
      `to_tsvector('simple', coalesce(${column}, '')) ${operator}`;
    const phraseMatch = (column: string) => `${column} ${operator}`;
    const expression = operator.startsWith('ILIKE') ? phraseMatch : match;
    return [
      `EXISTS (SELECT 1 FROM material_topics mt JOIN topics item ON item.id = mt.topic_id AND item.snapshot_id = :snapshotId WHERE mt.material_id = material.id AND mt.snapshot_id = :snapshotId AND (${expression('item.name')} OR EXISTS (SELECT 1 FROM topic_aliases alias WHERE alias.topic_id = item.id AND ${expression('alias.alias')})))`,
      `EXISTS (SELECT 1 FROM material_tools mt JOIN tools item ON item.id = mt.tool_id AND item.snapshot_id = :snapshotId WHERE mt.material_id = material.id AND mt.snapshot_id = :snapshotId AND (${expression('item.name')} OR EXISTS (SELECT 1 FROM tool_aliases alias WHERE alias.tool_id = item.id AND ${expression('alias.alias')})))`,
      `EXISTS (SELECT 1 FROM material_systems ms JOIN systems item ON item.id = ms.system_id AND item.snapshot_id = :snapshotId WHERE ms.material_id = material.id AND ms.snapshot_id = :snapshotId AND (${expression('item.name')} OR EXISTS (SELECT 1 FROM system_aliases alias WHERE alias.system_id = item.id AND ${expression('alias.alias')})))`,
      `EXISTS (SELECT 1 FROM event_materials em JOIN event_series_editions ese ON ese.event_edition_id = em.event_edition_id AND ese.snapshot_id = :snapshotId JOIN event_series item ON item.id = ese.event_series_id AND item.snapshot_id = :snapshotId WHERE em.material_id = material.id AND em.snapshot_id = :snapshotId AND (${expression('item.name')} OR EXISTS (SELECT 1 FROM event_series_aliases alias WHERE alias.event_series_id = item.id AND ${expression('alias.alias')})))`,
    ].join(' OR ');
  }

  private addTermFilters(
    query: SelectQueryBuilder<TrainingMaterial>,
    terms: string[] | undefined,
    snapshotId: string,
  ): void {
    if (!terms?.length) return;
    for (const [index, term] of terms.entries()) {
      const parameter = `term_${index}_pattern`;
      query.andWhere(
        `(
          regexp_replace(coalesce(material.title, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\'
          OR regexp_replace(coalesce(material.description, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM material_topics mt JOIN topics topic ON topic.id = mt.topic_id AND topic.snapshot_id = :snapshotId WHERE mt.material_id = material.id AND mt.snapshot_id = :snapshotId AND (regexp_replace(coalesce(topic.name, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\' OR EXISTS (SELECT 1 FROM topic_aliases alias WHERE alias.topic_id = topic.id AND regexp_replace(coalesce(alias.alias, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\')))
          OR EXISTS (SELECT 1 FROM material_tools mt JOIN tools tool ON tool.id = mt.tool_id AND tool.snapshot_id = :snapshotId WHERE mt.material_id = material.id AND mt.snapshot_id = :snapshotId AND (regexp_replace(coalesce(tool.name, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\' OR EXISTS (SELECT 1 FROM tool_aliases alias WHERE alias.tool_id = tool.id AND regexp_replace(coalesce(alias.alias, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\')))
          OR EXISTS (SELECT 1 FROM material_systems ms JOIN systems system ON system.id = ms.system_id AND system.snapshot_id = :snapshotId WHERE ms.material_id = material.id AND ms.snapshot_id = :snapshotId AND (regexp_replace(coalesce(system.name, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\' OR EXISTS (SELECT 1 FROM system_aliases alias WHERE alias.system_id = system.id AND regexp_replace(coalesce(alias.alias, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\')))
          OR EXISTS (SELECT 1 FROM event_materials em JOIN event_series_editions ese ON ese.event_edition_id = em.event_edition_id AND ese.snapshot_id = :snapshotId JOIN event_series series ON series.id = ese.event_series_id AND series.snapshot_id = :snapshotId WHERE em.material_id = material.id AND em.snapshot_id = :snapshotId AND (regexp_replace(coalesce(series.name, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\' OR EXISTS (SELECT 1 FROM event_series_aliases alias WHERE alias.event_series_id = series.id AND regexp_replace(coalesce(alias.alias, ''), '\\s+', ' ', 'g') ILIKE :${parameter} ESCAPE '\\')))
        )`,
        { [parameter]: `%${term.replace(/[\\%_]/g, '\\$&')}%`, snapshotId },
      );
    }
  }

  private applyRelationshipFilters(
    query: SelectQueryBuilder<TrainingMaterial>,
    filters: MaterialFilters,
    snapshotId: string,
  ): void {
    this.addExists(query, 'material_topics', 'topic_id', filters.topic, {
      snapshotId,
    });
    this.addExists(query, 'material_tools', 'tool_id', filters.tool, {
      snapshotId,
    });
    this.addExists(query, 'material_systems', 'system_id', filters.system, {
      snapshotId,
    });
    this.addExists(
      query,
      'material_instructors',
      'person_id',
      filters.instructor,
      { snapshotId },
    );
    this.addExists(
      query,
      'event_materials',
      'event_edition_id',
      filters.eventEdition,
      { snapshotId },
    );
    this.addResourceTypeFilter(query, filters, snapshotId);
    this.addEventSeriesFilter(query, filters, snapshotId);
  }

  private addExists(
    query: SelectQueryBuilder<TrainingMaterial>,
    table: string,
    filterColumn: string,
    filterValue: string | undefined,
    parameters: { snapshotId: string },
  ): void {
    if (!filterValue) return;
    const parameterName = `filter_${filterColumn}`;
    const catalogTable = new Map([
      ['topic_id', 'topics'],
      ['tool_id', 'tools'],
      ['system_id', 'systems'],
      ['person_id', 'people'],
    ]).get(filterColumn);
    const catalogJoin = catalogTable
      ? `JOIN ${catalogTable} catalog ON catalog.id = relation.${filterColumn} AND catalog.snapshot_id = :snapshotId`
      : '';
    const nameMatch = catalogTable
      ? `OR lower(catalog.name) = lower(:${parameterName})`
      : '';
    query.andWhere(
      `EXISTS (SELECT 1 FROM ${table} relation ${catalogJoin} WHERE relation.material_id = material.id AND relation.snapshot_id = :snapshotId AND (relation.${filterColumn} = :${parameterName} ${nameMatch}))`,
      { ...parameters, [parameterName]: filterValue },
    );
  }

  private addResourceTypeFilter(
    query: SelectQueryBuilder<TrainingMaterial>,
    filters: MaterialFilters,
    snapshotId: string,
  ): void {
    if (!filters.resourceType) return;
    query.andWhere(
      `EXISTS (SELECT 1 FROM material_resources mr JOIN content_resources resource ON resource.id = mr.resource_id WHERE mr.material_id = material.id AND mr.snapshot_id = :snapshotId AND resource.snapshot_id = :snapshotId AND resource.resource_type = :resourceType)`,
      { snapshotId, resourceType: filters.resourceType },
    );
  }

  private addEventSeriesFilter(
    query: SelectQueryBuilder<TrainingMaterial>,
    filters: MaterialFilters,
    snapshotId: string,
  ): void {
    if (!filters.eventSeries) return;
    query.andWhere(
      `EXISTS (SELECT 1 FROM event_materials em JOIN event_series_editions ese ON ese.event_edition_id = em.event_edition_id WHERE em.material_id = material.id AND em.snapshot_id = :snapshotId AND ese.snapshot_id = :snapshotId AND ese.event_series_id = :eventSeries)`,
      { snapshotId, eventSeries: filters.eventSeries },
    );
  }

  private async hydrate(
    materials: TrainingMaterial[],
    snapshotId: string,
  ): Promise<MaterialRecord[]> {
    const materialIds = materials.map(({ id }) => id);
    if (materialIds.length === 0) return [];

    const [topics, tools, systems, instructors, resources, events, series] =
      await Promise.all([
        this.findMaterialTopics(materialIds, snapshotId),
        this.findMaterialTools(materialIds, snapshotId),
        this.findMaterialSystems(materialIds, snapshotId),
        this.findMaterialInstructors(materialIds, snapshotId),
        this.findMaterialResources(materialIds, snapshotId),
        this.findMaterialEvents(materialIds, snapshotId),
        this.findMaterialSeries(materialIds, snapshotId),
      ]);

    return materials.map((material) => ({
      material,
      seriesIds: series
        .filter((item) => item.materialId === material.id)
        .map((item) => item.seriesId),
      topics: topics
        .filter((item) => item.materialId === material.id)
        .map((item) => item.topic),
      tools: tools
        .filter((item) => item.materialId === material.id)
        .map((item) => item.tool),
      systems: systems
        .filter((item) => item.materialId === material.id)
        .map((item) => item.system),
      instructors: instructors
        .filter((item) => item.materialId === material.id)
        .map((item) => item.person),
      resources: resources
        .filter((item) => item.materialId === material.id)
        .map((item) => item.resource),
      eventEditions: events
        .filter((item) => item.materialId === material.id)
        .map((item) => item.eventEdition),
    }));
  }

  private findMaterialSeries(materialIds: string[], snapshotId: string) {
    return this.dataSource.query<{ materialId: string; seriesId: string }[]>(
      `SELECT DISTINCT em.material_id AS "materialId", ese.event_series_id AS "seriesId"
       FROM event_materials em
       JOIN event_series_editions ese
         ON ese.event_edition_id = em.event_edition_id AND ese.snapshot_id = em.snapshot_id
       WHERE em.snapshot_id = $1 AND em.material_id = ANY($2)
       ORDER BY 1, 2`,
      [snapshotId, materialIds],
    );
  }

  private findMaterialTopics(materialIds: string[], snapshotId: string) {
    return this.dataSource.getRepository(MaterialTopic).find({
      where: { materialId: In(materialIds), snapshotId },
      relations: { topic: true },
    });
  }

  private findMaterialTools(materialIds: string[], snapshotId: string) {
    return this.dataSource.getRepository(MaterialTool).find({
      where: { materialId: In(materialIds), snapshotId },
      relations: { tool: true },
    });
  }

  private findMaterialSystems(materialIds: string[], snapshotId: string) {
    return this.dataSource.getRepository(MaterialSystem).find({
      where: { materialId: In(materialIds), snapshotId },
      relations: { system: true },
    });
  }

  private findMaterialInstructors(materialIds: string[], snapshotId: string) {
    return this.dataSource.getRepository(MaterialInstructor).find({
      where: { materialId: In(materialIds), snapshotId },
      relations: { person: true },
    });
  }

  private findMaterialResources(materialIds: string[], snapshotId: string) {
    return this.dataSource.getRepository(MaterialResource).find({
      where: { materialId: In(materialIds), snapshotId },
      relations: { resource: true },
    });
  }

  private findMaterialEvents(materialIds: string[], snapshotId: string) {
    return this.dataSource.getRepository(EventMaterial).find({
      where: { materialId: In(materialIds), snapshotId },
      relations: { eventEdition: true },
    });
  }
}
