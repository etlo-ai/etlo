export const AGGREGATE_FNS: ReadonlySet<string> = new Set(
  'count count_star sum avg min max arg_max arg_min arg_max_null arg_min_null min_by max_by any_value first last string_agg group_concat list list_agg listagg array_agg median mode quantile quantile_cont quantile_disc percentile_cont percentile_disc approx_count_distinct approx_quantile bool_and bool_or bit_and bit_or bit_xor stddev stddev_pop stddev_samp variance var_pop var_samp covar_pop covar_samp histogram fsum kahan_sum product mad skewness kurtosis corr'.split(
    ' ',
  ),
)
