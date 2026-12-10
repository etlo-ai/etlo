-- One row per deal with its owner and company attached.
-- Both joins are many-to-one, so deal amounts are never duplicated.
select
  d.id,
  d.name,
  d.amount,
  d.stage,
  d.is_closed,
  d.is_won,
  d.created_at,
  d.closed_at,
  d.updated_at,
  o.name as owner,
  o.team,
  c.name as company,
  c.industry,
  c.country
from demo.deal d
left join demo.owner o on o.id = d.owner_id
left join demo.company c on c.id = d.company_id
