-- Closed deals per month. "Revenue" here means closed-won deal value.
select
  date_trunc('month', local_time(closed_at))::date as month,
  coalesce(sum(amount) filter (where is_won), 0) as won_revenue,
  count(*) filter (where is_won) as won_deals,
  count(*) as closed_deals
from models.deals
where is_closed
group by 1
order by 1
