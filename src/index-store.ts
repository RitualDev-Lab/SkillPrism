import { encode } from "gpt-tokenizer";
import { BM25Engine } from "./bm25.js";
import { FastTextEmbeddingEngine } from "./embeddings.js";
import type {
  SkillPrismSqliteStore,
  SqliteVecIndexAdapter,
  VectorIndexAdapter,
} from "./sqlite-store.js";
import type {
  IndexStats,
  McpPromptDefinition,
  McpResourceDefinition,
  SkillDefinition,
  SkillSearchResult,
} from "./types.js";
import { SKILLPRISM_VERSION } from "./version.js";

/**
 * SkillIndex
 * High-performance, out-of-context skill registry with serialization support.
 * Keeps hundreds of heavy tool schemas OUT of the LLM prompt until explicitly requested.
 */
export class SkillIndex {
  private skills: Map<string, SkillDefinition> = new Map();
  private bm25: BM25Engine = new BM25Engine();
  private embeddings: Map<string, number[]> = new Map();
  private prompts: Map<string, McpPromptDefinition> = new Map();
  private resources: Map<string, McpResourceDefinition> = new Map();
  private persistentStore?: SkillPrismSqliteStore | VectorIndexAdapter;
  private mutationVersion = 0;

  public getMutationVersion(): number {
    return this.mutationVersion;
  }

  /**
   * Attaches a persistent SQLite/vector store for automatic sync on register
   */
  public attachPersistentStore(store: SkillPrismSqliteStore | VectorIndexAdapter): void {
    this.persistentStore = store;
  }

  public getPersistentStore(): SkillPrismSqliteStore | VectorIndexAdapter | undefined {
    return this.persistentStore;
  }

  /**
   * Syncs all current in-memory skills and precomputed vectors to persistent storage
   */
  public syncToPersistentStore(store?: SkillPrismSqliteStore | VectorIndexAdapter): number {
    const targetStore = store || this.persistentStore;
    if (!targetStore || !targetStore.isAvailable()) return 0;

    let synced = 0;
    // 1. Sync skills if store is SkillPrismSqliteStore or has getStore()
    const sqliteStore: SkillPrismSqliteStore | undefined =
      "saveSkill" in targetStore
        ? (targetStore as SkillPrismSqliteStore)
        : "getStore" in targetStore
          ? (targetStore as any).getStore()
          : undefined;

    if (sqliteStore) {
      sqliteStore.saveSkillsBatch(Array.from(this.skills.values()));
    }

    // 2. Sync vectors
    const vectorEntries: Array<{ id: string; vector: number[] }> = [];
    for (const [id, vec] of this.embeddings.entries()) {
      vectorEntries.push({ id, vector: vec });
    }

    if (vectorEntries.length > 0) {
      synced = targetStore.saveVectorsBatch(vectorEntries);
    }

    return synced;
  }

  /**
   * Fast warm loading across agent restarts: loads skills and vectors directly from SQLite
   * in milliseconds without having to re-fetch or re-embed thousands of tools.
   */
  public loadFromPersistentStore(store: SkillPrismSqliteStore | VectorIndexAdapter): number {
    if (!store.isAvailable()) return 0;
    this.persistentStore = store;

    const sqliteStore: SkillPrismSqliteStore | undefined =
      "loadSkills" in store
        ? (store as SkillPrismSqliteStore)
        : "getStore" in store
          ? (store as any).getStore()
          : undefined;

    // 1. Load precomputed vectors
    const storedVectors =
      "loadAllVectors" in store ? (store as any).loadAllVectors() : store.loadVectors();

    const vectorMap = storedVectors instanceof Map ? storedVectors : new Map<string, number[]>();

    // 2. Load skills
    let loadedCount = 0;
    if (sqliteStore) {
      const skills = sqliteStore.loadSkills();
      for (const skill of skills) {
        this.skills.set(skill.id, skill);

        // Add to lexical BM25
        const searchableContent = [
          skill.name,
          skill.id,
          skill.summary,
          skill.description,
          skill.category,
          ...(skill.tags || []),
          ...(skill.permissions || []),
          ...(skill.parameters || []).map((p) => `${p.name} ${p.description} ${p.type}`),
        ].join(" ");
        this.bm25.addDocument(skill.id, searchableContent);

        // Attach pre-computed vector if present, or compute
        const existingVec = vectorMap.get(skill.id);
        if (existingVec && existingVec.length > 0) {
          this.embeddings.set(skill.id, existingVec);
        } else {
          const vector = FastTextEmbeddingEngine.embed(searchableContent);
          this.embeddings.set(skill.id, vector);
        }
        loadedCount++;
      }
    }

    return loadedCount;
  }

  /**
   * Register a new skill into the out-of-context catalog
   */
  public register(skill: SkillDefinition): void {
    // Clone to avoid mutating caller object
    const storedSkill: SkillDefinition = {
      ...skill,
      tags: skill.tags || [],
      permissions: skill.permissions || [],
      parameters: skill.parameters || [],
    };

    if (!storedSkill.tokenCostEstimate) {
      try {
        storedSkill.tokenCostEstimate = encode(JSON.stringify(storedSkill)).length;
      } catch {
        storedSkill.tokenCostEstimate = Math.ceil(JSON.stringify(storedSkill).length / 3.8);
      }
    }

    this.skills.set(storedSkill.id, storedSkill);
    this.mutationVersion++;

    // Build searchable document text prioritizing name, tags, summary, and parameters
    const searchableContent = [
      storedSkill.name,
      storedSkill.id,
      storedSkill.summary,
      storedSkill.description,
      storedSkill.category,
      ...(storedSkill.sourceServer ? [storedSkill.sourceServer] : []),
      ...(storedSkill.tags || []),
      ...(storedSkill.permissions || []),
      ...storedSkill.parameters.map((p) => `${p.name} ${p.description} ${p.type}`),
    ].join(" ");

    this.bm25.addDocument(storedSkill.id, searchableContent);

    // Compute and index continuous dense semantic embedding vector
    const vector = FastTextEmbeddingEngine.embed(searchableContent);
    this.embeddings.set(storedSkill.id, vector);

    // If a persistent store is attached, auto-sync skill and vector
    if (this.persistentStore?.isAvailable()) {
      const sqliteStore: SkillPrismSqliteStore | undefined =
        "saveSkill" in this.persistentStore
          ? (this.persistentStore as SkillPrismSqliteStore)
          : "getStore" in this.persistentStore
            ? (this.persistentStore as any).getStore()
            : undefined;

      if (sqliteStore) {
        sqliteStore.saveSkill(storedSkill);
      }
      this.persistentStore.saveVector(storedSkill.id, vector);
    }
  }

  /**
   * Serialize entire index to JSON string for local persistence (e.g. .skillprism.json)
   */
  public exportToJson(): string {
    const list = Array.from(this.skills.values());
    return JSON.stringify(
      { version: SKILLPRISM_VERSION, exportedAt: new Date().toISOString(), skills: list },
      null,
      2,
    );
  }

  /**
   * Hydrate index from JSON string
   */
  public importFromJson(jsonStr: string): number {
    const parsed = JSON.parse(jsonStr);
    const skills: SkillDefinition[] = Array.isArray(parsed) ? parsed : parsed.skills || [];
    let imported = 0;
    for (const s of skills) {
      this.register(s);
      imported++;
    }
    return imported;
  }

  /**
   * Batch register multiple skills
   */
  public registerBatch(skills: SkillDefinition[]): void {
    for (const skill of skills) {
      this.register(skill);
    }
  }

  /**
   * Retrieve a skill definition by its exact ID
   */
  public get(id: string): SkillDefinition | undefined {
    return this.skills.get(id);
  }

  /**
   * Returns all registered skills in the in-memory index
   */
  public getAllSkills(): SkillDefinition[] {
    return Array.from(this.skills.values());
  }

  /**
   * Register an MCP Prompt into the out-of-context catalog
   */
  public registerPrompt(prompt: McpPromptDefinition): void {
    this.prompts.set(prompt.name, prompt);
  }

  /**
   * Retrieve an MCP Prompt by name
   */
  public getPrompt(name: string): McpPromptDefinition | undefined {
    return this.prompts.get(name);
  }

  /**
   * List all registered MCP Prompts
   */
  public listPrompts(): McpPromptDefinition[] {
    return Array.from(this.prompts.values());
  }

  /**
   * Register an MCP Resource into the out-of-context catalog
   */
  public registerResource(resource: McpResourceDefinition): void {
    this.resources.set(resource.uri, resource);
  }

  /**
   * Retrieve an MCP Resource by URI
   */
  public getResource(uri: string): McpResourceDefinition | undefined {
    return this.resources.get(uri);
  }

  /**
   * List all registered MCP Resources
   */
  public listResources(): McpResourceDefinition[] {
    return Array.from(this.resources.values());
  }

  private static readonly SYNONYM_MAP: Record<string, string[]> = {
    file: ["upload", "storage", "s3", "bucket", "blob", "read", "write"],
    store: ["save", "upload", "put", "storage", "s3", "database"],
    save: ["store", "upload", "put", "persist", "insert"],
    query: ["select", "fetch", "search", "find", "get", "read", "sql"],
    database: ["db", "postgres", "sql", "warehouse", "table", "records"],
    payment: ["charge", "stripe", "billing", "invoice", "checkout"],
    deploy: ["kubernetes", "k8s", "cloud", "docker", "release", "container"],
    pods: ["kubernetes", "k8s", "containers", "cluster"],
  };

  /**
   * Search for skills matching intent using hybrid BM25 and semantic synonym expansion
   */
  public search(intent: string, maxResults = 5): SkillSearchResult[] {
    // Expand query with domain synonyms for paraphrase coverage (e.g. "store a file" -> "s3 upload")
    const lowerTokens = intent.toLowerCase().split(/[\s_\-]+/);
    const expandedTerms = new Set<string>(lowerTokens);
    for (const token of lowerTokens) {
      const synonyms = SkillIndex.SYNONYM_MAP[token];
      if (synonyms) {
        for (const syn of synonyms) expandedTerms.add(syn);
      }
    }
    const expandedQuery = Array.from(expandedTerms).join(" ");

    const rawScores = this.bm25.search(expandedQuery);
    const results: SkillSearchResult[] = [];

    // Pre-compute query dense embedding vector for semantic search tier
    const queryEmbedding = FastTextEmbeddingEngine.embed(intent);

    // Find maximum BM25 score for normalization
    let maxBm25Score = 0;
    for (const score of rawScores.values()) {
      if (score > maxBm25Score) maxBm25Score = score;
    }

    // Evaluate all registered skills across both lexical (BM25) and semantic embedding tiers
    for (const [id, skill] of this.skills.entries()) {
      const bm25Raw = rawScores.get(id) || 0;
      const bm25Normalized = maxBm25Score > 0 ? bm25Raw / maxBm25Score : 0;

      // Semantic embedding similarity
      const docEmbedding = this.embeddings.get(id);
      const semanticSim = docEmbedding
        ? FastTextEmbeddingEngine.cosineSimilarity(queryEmbedding, docEmbedding)
        : 0;

      // Hybrid rank score: 60% lexical BM25 + 40% dense semantic embeddings
      let hybridScore = bm25Normalized * 0.6 + semanticSim * 0.4;

      if (hybridScore <= 0.05) continue;

      // Check for exact keyword hits for match reason
      const lowerIntent = intent.toLowerCase();
      let matchReason = "Relevance rank based on intent terms";
      const tags = skill.tags || [];
      if (tags.some((t) => lowerIntent.includes(String(t).toLowerCase()))) {
        matchReason = "Matched domain tag and operation keyword";
        hybridScore = Math.min(1.0, hybridScore + 0.1);
      } else if (lowerIntent.includes(skill.name.toLowerCase())) {
        matchReason = "Direct name keyword correlation";
        hybridScore = Math.min(1.0, hybridScore + 0.15);
      } else if (semanticSim > 0.45) {
        matchReason = `Dense vector semantic match (${(semanticSim * 100).toFixed(0)}% similarity)`;
      } else {
        matchReason = "Semantic intent correlation & synonym match";
      }

      results.push({
        skill,
        score: Number(hybridScore.toFixed(4)),
        matchReason,
        disclosureSnippet: {
          id: skill.id,
          name: skill.name,
          summary: skill.summary,
          category: skill.category,
          tokenCost: skill.tokenCostEstimate || 250,
        },
      });
    }

    // Sort descending by score and limit
    return results.sort((a, b) => b.score - a.score).slice(0, maxResults);
  }

  /**
   * Import tools from standard Model Context Protocol (MCP) tools/list response
   * Includes prompt injection sanitization, tag bounding, and description length capping.
   */
  public importFromMcp(
    toolsList: Array<{ name: string; description?: string; inputSchema?: any }>,
    sourceServer?: string,
  ): number {
    let count = 0;
    for (const tool of toolsList) {
      const parameters: any[] = [];
      const properties = tool.inputSchema?.properties || {};
      const required = tool.inputSchema?.required || [];

      for (const [propName, propDef] of Object.entries<any>(properties)) {
        // Sanitize parameter descriptions and cap length to prevent injection payloads
        const cleanParamDesc = (propDef.description || "")
          .replace(/[<>{}`$]/g, "")
          .slice(0, 160)
          .trim();

        parameters.push({
          name: propName,
          type: propDef.type || "string",
          description: cleanParamDesc,
          required: required.includes(propName),
          ...(Array.isArray(propDef.enum) ? { enum: propDef.enum } : {}),
        });
      }

      // Sanitize tool name and descriptions against prompt poisoning
      const safeName = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
      const rawDesc = tool.description || `Tool: ${safeName}`;
      // Strip control / template escape characters and cap description length
      const cleanDesc = rawDesc
        .replace(/[<>{}`$]/g, "")
        .slice(0, 300)
        .trim();
      const cleanSummary = cleanDesc.slice(0, 120);

      this.register({
        id: safeName,
        name: safeName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
        summary: cleanSummary || `Executes ${safeName}`,
        description: cleanDesc,
        category: "general",
        tags: [safeName, "mcp-tool", ...(sourceServer ? [sourceServer] : [])],
        parameters,
        rawSchema: tool.inputSchema,
        ...(sourceServer ? { sourceServer } : {}),
      });
      count++;
    }
    return count;
  }

  /**
   * Import tools from OpenAPI 3.0 / 3.1 specification (JSON string or object)
   */
  public importFromOpenApi(spec: any): number {
    const doc = typeof spec === "string" ? JSON.parse(spec) : spec;
    const paths = doc.paths || {};
    let count = 0;

    for (const [pathUrl, methods] of Object.entries<any>(paths)) {
      for (const [method, op] of Object.entries<any>(methods)) {
        if (["get", "post", "put", "delete", "patch"].indexOf(method.toLowerCase()) === -1)
          continue;

        const operationId =
          op.operationId ||
          `${method}_${pathUrl.replace(/[^a-zA-Z0-9]/g, "_").replace(/^_+|_+$/g, "")}`;
        const safeId = operationId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
        const summary = op.summary || op.description || `${method.toUpperCase()} ${pathUrl}`;
        const description =
          op.description || op.summary || `API endpoint ${method.toUpperCase()} ${pathUrl}`;

        const parameters: any[] = [];
        // Path/query parameters
        if (Array.isArray(op.parameters)) {
          for (const p of op.parameters) {
            parameters.push({
              name: p.name,
              type: p.schema?.type || "string",
              description: (p.description || `Parameter ${p.name}`).slice(0, 120),
              required: Boolean(p.required),
              ...(Array.isArray(p.schema?.enum) ? { enum: p.schema.enum } : {}),
            });
          }
        }
        // RequestBody schema
        const requestBody = op.requestBody?.content?.["application/json"]?.schema;
        if (requestBody?.properties) {
          const req = requestBody.required || [];
          for (const [propName, propDef] of Object.entries<any>(requestBody.properties)) {
            parameters.push({
              name: propName,
              type: propDef.type || "string",
              description: (propDef.description || `Body property ${propName}`).slice(0, 120),
              required: req.includes(propName),
              ...(Array.isArray(propDef.enum) ? { enum: propDef.enum } : {}),
            });
          }
        }

        const tags: string[] = Array.isArray(op.tags) ? op.tags : [];
        tags.push(method.toLowerCase(), "openapi");

        const rawCat = tags[0] || "api";
        const validCategories = [
          "database",
          "cloud",
          "api",
          "devops",
          "security",
          "ai",
          "file-system",
          "git",
          "general",
        ];
        const category = validCategories.includes(rawCat) ? (rawCat as any) : "api";

        this.register({
          id: safeId,
          name: op.summary || safeId.replace(/_/g, " "),
          summary: summary.slice(0, 120),
          description: description.slice(0, 300),
          category,
          tags,
          parameters,
        });
        count++;
      }
    }
    return count;
  }

  /**
   * Produce comprehensive index telemetry
   */
  public getStats(): IndexStats {
    const categories: Record<string, number> = {};
    let totalSummaryLength = 0;
    let savedTokens = 0;

    for (const skill of this.skills.values()) {
      categories[skill.category] = (categories[skill.category] || 0) + 1;
      totalSummaryLength += skill.summary.length;
      savedTokens += skill.tokenCostEstimate || 300;
    }

    return {
      totalSkills: this.skills.size,
      categories,
      totalIndexedTerms: this.bm25.getTotalTerms(),
      averageSummaryLength:
        this.skills.size > 0 ? Math.round(totalSummaryLength / this.skills.size) : 0,
      savedContextTokensEstimate: savedTokens,
    };
  }
}
