import { PostgreSQL, SQLDialect } from '@codemirror/lang-sql'

export const DUCKDB_KEYWORDS =
  'qualify exclude replace pivot unpivot pivot_longer pivot_wider summarize asof positional anti semi glob sample using describe macro struct map list columns'

const DUCKDB_TYPES =
  'tinyint utinyint usmallint uinteger ubigint hugeint uhugeint varint blob string struct map union list enum bitstring timestamp_s timestamp_ms timestamp_ns'

const DUCKDB_FUNCTIONS = [
  'count sum avg min max any_value arg_max arg_min bool_and bool_or count_if string_agg group_concat median mode quantile quantile_cont quantile_disc approx_count_distinct approx_quantile stddev stddev_pop stddev_samp variance var_pop var_samp corr histogram product fsum favg array_agg',
  'row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value',
  'date_trunc date_part date_diff datediff date_add date_sub datepart datetrunc strftime strptime epoch epoch_ms make_date make_time make_timestamp now today age last_day dayname monthname week quarter dayofweek isodow yearweek to_timestamp time_bucket generate_series',
  'concat concat_ws length lower upper trim ltrim rtrim lpad rpad substring substr reverse repeat split_part string_split regexp_matches regexp_replace regexp_extract regexp_full_match contains starts_with ends_with prefix suffix strpos instr format printf md5 sha256 hash levenshtein jaro_winkler_similarity',
  'list_value list_extract list_element list_concat list_contains list_has list_distinct list_sort list_reverse list_transform list_filter list_reduce list_aggregate list_sum list_slice array_length array_contains unnest flatten len struct_pack struct_extract struct_insert map_keys map_values map_extract element_at',
  'json_extract json_extract_string json_value json_keys json_array_length json_object json_array json_type to_json from_json json_transform',
  'read_json read_json_auto read_csv read_csv_auto read_parquet',
  'coalesce ifnull nullif greatest least abs round ceil floor sqrt pow power ln log exp mod sign random uuid gen_random_uuid typeof try_cast iif',
].join(' ')

const COLUMN_NAMES = new Set(['id', 'name', 'owner', 'label', 'source', 'version'])

export const DuckDB = SQLDialect.define({
  ...PostgreSQL.spec,
  keywords: `${(PostgreSQL.spec.keywords ?? '')
    .split(' ')
    .filter((word) => !COLUMN_NAMES.has(word))
    .join(' ')} ${DUCKDB_KEYWORDS}`,
  types: `${PostgreSQL.spec.types} ${DUCKDB_TYPES}`,
  builtin: DUCKDB_FUNCTIONS,
})
