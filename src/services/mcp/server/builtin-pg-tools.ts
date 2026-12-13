/** The tools of the built-in database server: the same list as pgsql_mcp/app_mcp/server.py (test/scripts/mcp-parity.mjs checks it) */
export const BUILTIN_TOOLS: { name: string; description: string; inputSchema: Record<string, unknown> }[] = [
  {
    "name": "discover_schemas",
    "description": "List all schemas in the connected PostgreSQL database",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": []
    }
  },
  {
    "name": "discover_objects",
    "description": "List all database objects (tables, views, functions, sequences, enums) in a schema. Use discover_schemas first to see available schemas.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "schema": {
          "type": "string",
          "description": "Schema name — use the schema from the user's context, do NOT assume 'public'"
        }
      },
      "required": [
        "schema"
      ]
    }
  },
  {
    "name": "describe_table",
    "description": "Get full detail for a table or view: columns, types, constraints, indexes, triggers, row estimate",
    "inputSchema": {
      "type": "object",
      "properties": {
        "schema": {
          "type": "string",
          "description": "Schema name — use the schema from the user's context, do NOT assume 'public'"
        },
        "name": {
          "type": "string",
          "description": "Table or view name"
        }
      },
      "required": [
        "schema",
        "name"
      ]
    }
  },
  {
    "name": "describe_function",
    "description": "Get function signature, body, language, and volatility",
    "inputSchema": {
      "type": "object",
      "properties": {
        "schema": {
          "type": "string",
          "description": "Schema name — use the schema from the user's context, do NOT assume 'public'"
        },
        "name": {
          "type": "string",
          "description": "Function name"
        }
      },
      "required": [
        "schema",
        "name"
      ]
    }
  },
  {
    "name": "describe_sequence",
    "description": "Get sequence details: data type, start, increment, current value, owned by",
    "inputSchema": {
      "type": "object",
      "properties": {
        "schema": {
          "type": "string",
          "description": "Schema name — use the schema from the user's context, do NOT assume 'public'"
        },
        "name": {
          "type": "string",
          "description": "Sequence name"
        }
      },
      "required": [
        "schema",
        "name"
      ]
    }
  },
  {
    "name": "enable_objects",
    "description": "Enable specific database objects for AI context. Only enabled objects are included when generating SQL.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "objects": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "schema": {
                "type": "string",
                "description": "Schema name"
              },
              "type": {
                "type": "string",
                "enum": [
                  "table",
                  "view",
                  "function",
                  "sequence",
                  "enum"
                ]
              },
              "name": {
                "type": "string"
              }
            },
            "required": [
              "schema",
              "name",
              "type"
            ]
          },
          "description": "List of objects to enable"
        }
      },
      "required": [
        "objects"
      ]
    }
  },
  {
    "name": "disable_objects",
    "description": "Disable specific database objects from AI context",
    "inputSchema": {
      "type": "object",
      "properties": {
        "objects": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "schema": {
                "type": "string",
                "description": "Schema name"
              },
              "type": {
                "type": "string"
              },
              "name": {
                "type": "string"
              }
            },
            "required": [
              "schema",
              "name",
              "type"
            ]
          }
        }
      },
      "required": [
        "objects"
      ]
    }
  },
  {
    "name": "list_enabled",
    "description": "Show all currently enabled database objects",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": []
    }
  },
  {
    "name": "enable_all_in_schema",
    "description": "Enable ALL objects in a schema for AI context",
    "inputSchema": {
      "type": "object",
      "properties": {
        "schema": {
          "type": "string",
          "description": "Schema name — use the schema from the user's context"
        }
      },
      "required": [
        "schema"
      ]
    }
  },
  {
    "name": "get_enabled_context",
    "description": "Get the full schema context text for all enabled objects. This is what gets injected into AI prompts.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": []
    }
  },
  {
    "name": "run_readonly_query",
    "description": "Execute ONE read-only query (SELECT, WITH, EXPLAIN, SHOW, VALUES or TABLE) for schema exploration, in a read-only transaction with a 10s timeout. Returns at most `limit` rows (max 1000).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "sql": {
          "type": "string",
          "description": "SELECT query to execute"
        },
        "limit": {
          "type": "integer",
          "default": 100,
          "description": "Max rows to return"
        }
      },
      "required": [
        "sql"
      ]
    }
  },
  {
    "name": "get_ddl",
    "description": "Get the full SQL DDL definition (CREATE statement source code) for any database object: table, view, function, sequence, or enum",
    "inputSchema": {
      "type": "object",
      "properties": {
        "schema": {
          "type": "string",
          "description": "Schema name — use the schema from the user's context, do NOT assume 'public'"
        },
        "name": {
          "type": "string",
          "description": "Object name (table, view, function, sequence, or enum)"
        },
        "object_type": {
          "type": "string",
          "enum": [
            "table",
            "view",
            "function",
            "sequence",
            "enum"
          ],
          "description": "Type of database object"
        }
      },
      "required": [
        "schema",
        "name",
        "object_type"
      ]
    }
  },
  {
    "name": "compare_schemas",
    "description": "Compare the schema of the primary connected database against a second database. Returns a structured diff: objects only in left (source), only in right (target), present in both but with different DDL (drift), and objects identical in both. Use this to detect schema drift between ST and PROD environments.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "second_conn": {
          "type": "string",
          "description": "Connection string for the second (target) database, e.g. postgresql://user:password@host:5432/dbname"
        },
        "schema": {
          "type": "string",
          "default": "public",
          "description": "Schema to compare in the primary (source) database (default: public)"
        },
        "second_schema": {
          "type": "string",
          "description": "Schema to compare in the second (target) database, when its name differs (e.g. test zp_st vs prod zp). Default: the same as schema. Schema-qualified names in the DDL are compared without the schema name."
        },
        "object_types": {
          "type": "array",
          "items": {
            "type": "string",
            "enum": [
              "table",
              "view",
              "function",
              "sequence",
              "enum"
            ]
          },
          "default": [
            "table",
            "view",
            "function"
          ],
          "description": "Object types to include in the comparison"
        }
      },
      "required": [
        "second_conn"
      ]
    }
  }
];
