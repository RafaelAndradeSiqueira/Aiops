export interface PageQuery {
  page?: number;
  pageSize?: number;
}

export function paginate(query: PageQuery) {
  const page = Math.max(1, Number(query.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize ?? 20)));

  return { skip: (page - 1) * pageSize, take: pageSize, page, pageSize };
}
