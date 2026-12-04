from fastapi import APIRouter, Query, HTTPException, status, Path, Response, Request
from typing import List, Dict, Any, Optional
from pydantic import BaseModel, Field

from app_logging import get_audit_logger, get_logger
from api.supa_auth import get_client_ip

# Import from main project
from crawler import WebCrawler
from db_client import SupabaseClient

logger = get_logger(__name__)
audit = get_audit_logger()

# Create router
router = APIRouter()

# Define models
class Site(BaseModel):
    id: int
    name: str
    url: str
    description: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    page_count: Optional[int] = None
    last_crawled_at: Optional[str] = None
    crawl_job_status: Optional[str] = None
    # Consistent activity overview (single snapshot); optional so older payloads still validate.
    chunk_count: Optional[int] = None
    total_row_count: Optional[int] = None

    class Config:
        arbitrary_types_allowed = True

    @classmethod
    def from_dict(cls, site_dict):
        """Create a Site from a dictionary, converting datetime to string if needed."""
        if 'created_at' in site_dict and site_dict['created_at'] is not None:
            if not isinstance(site_dict['created_at'], str):
                site_dict['created_at'] = str(site_dict['created_at'])
        if 'updated_at' in site_dict and site_dict['updated_at'] is not None:
            if not isinstance(site_dict['updated_at'], str):
                site_dict['updated_at'] = str(site_dict['updated_at'])
        if 'last_crawled_at' in site_dict and site_dict['last_crawled_at'] is not None:
            if not isinstance(site_dict['last_crawled_at'], str):
                site_dict['last_crawled_at'] = str(site_dict['last_crawled_at'])
        return cls(**site_dict)


def _iso_or_none(val: Any) -> Optional[str]:
    if val is None:
        return None
    return val if isinstance(val, str) else str(val)


def _apply_activity_overview(
    site_dict: Dict[str, Any], overview: Optional[Dict[str, Any]]
) -> Dict[str, Any]:
    """Merge one consistent activity snapshot (job + counts) onto a site dict.

    ``overview`` comes from SupabaseClient.get_crawl_activity_overview_by_site,
    whose job status and page counts share one database snapshot. Sites without
    a job keep an empty status; sites without pages get zero counts.
    """
    overview = overview or {}
    job = overview.get("job") or None
    status = overview.get("status") if job else None
    parent_n = int(overview.get("parent_page_count", 0) or 0)
    total_n = int(overview.get("total_row_count", 0) or 0)

    last_crawled_at: Optional[str] = None
    if job:
        fin = job.get("finished_at")
        if fin:
            last_crawled_at = _iso_or_none(fin)
        elif status in ("running", "queued"):
            last_crawled_at = _iso_or_none(job.get("started_at")) or _iso_or_none(
                job.get("updated_at")
            )
        if last_crawled_at is None:
            last_crawled_at = _iso_or_none(job.get("updated_at"))
    if last_crawled_at is None:
        last_crawled_at = _iso_or_none(
            site_dict.get("updated_at") or site_dict.get("created_at")
        )

    out = dict(site_dict)
    out["crawl_job_status"] = status
    out["last_crawled_at"] = last_crawled_at
    out["page_count"] = parent_n
    out["chunk_count"] = int(overview.get("chunk_count", max(0, total_n - parent_n)) or 0)
    out["total_row_count"] = total_n
    return out

class SiteList(BaseModel):
    sites: List[Site]
    count: int

class Page(BaseModel):
    id: int
    site_id: Optional[int] = None
    url: str
    title: Optional[str] = None
    content: Optional[str] = None
    content_preview: Optional[str] = Field(
        default=None,
        description="First N characters of raw page markdown when include_content=false (for markdown previews in list UIs).",
    )
    content_length: Optional[int] = None
    content_truncated: Optional[bool] = None
    summary: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None
    is_chunk: bool = False
    chunk_index: Optional[int] = None
    parent_id: Optional[int] = None
    parent_title: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None

    class Config:
        arbitrary_types_allowed = True

    @classmethod
    def from_dict(cls, page_dict):
        """Create a Page from a dictionary, converting datetime to string if needed."""
        if 'created_at' in page_dict and page_dict['created_at'] is not None:
            if not isinstance(page_dict['created_at'], str):
                page_dict['created_at'] = str(page_dict['created_at'])
        if 'updated_at' in page_dict and page_dict['updated_at'] is not None:
            if not isinstance(page_dict['updated_at'], str):
                page_dict['updated_at'] = str(page_dict['updated_at'])
        return cls(**page_dict)

class PageList(BaseModel):
    pages: List[Page]
    count: int
    site_id: int
    site_name: str

@router.get("", response_model=SiteList)
async def list_sites(
    include_chunks: bool = Query(False, description="Include chunks in page count")
):
    """
    List all crawled sites.

    - **include_chunks**: Whether to include chunks in the page count
    """
    try:
        db_client = SupabaseClient()
        sites = db_client.get_all_sites()

        # One consistent snapshot for every site: latest job + page counts come
        # from the same database read, so a finished crawl never pairs with
        # pre-crawl counts.
        overview_by_site = db_client.get_crawl_activity_overview_by_site()

        # Get page count for each site
        site_list = []
        for site in sites:
            site_data = _apply_activity_overview(
                site, overview_by_site.get(int(site["id"]))
            )
            if include_chunks:
                # Legacy callers asked page_count to include chunks; the parent
                # count remains available via total_row_count/chunk_count.
                site_data["page_count"] = site_data["total_row_count"]
            site_list.append(Site.from_dict(site_data))

        return SiteList(
            sites=site_list,
            count=len(site_list)
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Error listing sites: {str(e)}"
        )

@router.get("/{site_id}", response_model=Site)
async def get_site(
    site_id: int = Path(..., description="The ID of the site"),
    include_chunks: bool = Query(False, description="Include chunks in page count")
):
    """
    Get a site by ID.

    - **site_id**: The ID of the site
    - **include_chunks**: Whether to include chunks in the page count
    """
    try:
        db_client = SupabaseClient()
        site = db_client.get_site_by_id(site_id)

        if not site:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Site with ID {site_id} not found"
            )

        # One consistent snapshot for this site: job status and page counts
        # share the same database read, so a just-finished crawl cannot return
        # a completed status alongside pre-crawl counts.
        overview = db_client.get_crawl_activity_overview_by_site(site_id).get(site_id)
        site_data = _apply_activity_overview(site, overview)
        if include_chunks:
            site_data["page_count"] = site_data["total_row_count"]
        return Site.from_dict(site_data)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Error getting site: {str(e)}"
        )


@router.delete("/{site_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_site(
    request: Request,
    site_id: int = Path(..., description="The ID of the site to delete"),
):
    """
    Delete a site and all of its pages, chunks, and crawl jobs (database CASCADE).
    """
    try:
        db_client = SupabaseClient()
        site = db_client.get_site_by_id(site_id)
        if not site:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Site with ID {site_id} not found",
            )
        sname = site.get("name") or ""
        surl = site.get("url") or ""
        deleted = db_client.delete_site(site_id)
        if not deleted:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Site with ID {site_id} not found",
            )
        ip = get_client_ip(request) or "unknown"
        msg = "site_deleted site_id=%s name=%r url=%r client_ip=%s"
        args = (site_id, sname, surl, ip)
        audit.info(msg, *args)
        logger.info(msg, *args)
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Error deleting site: {str(e)}",
        )


@router.get("/{site_id}/pages", response_model=PageList)
async def get_site_pages(
    site_id: int = Path(..., description="The ID of the site"),
    include_chunks: bool = Query(False, description="Include chunks in the results"),
    limit: int = Query(100, ge=1, le=1000, description="Maximum number of pages to return"),
    offset: int = Query(0, ge=0, description="Number of pages to skip"),
    include_content: bool = Query(False, description="Include page content in the listing"),
    content_chars: int = Query(10000, ge=0, le=20000, description="Maximum content characters per page when include_content=true"),
    preview_chars: int = Query(500, ge=0, le=5000, description="When include_content=false, length of raw markdown returned in content_preview"),
):
    """
    Get pages for a specific site.

    - **site_id**: The ID of the site
    - **include_chunks**: Whether to include chunks in the results
    - **limit**: Maximum number of pages to return
    - **content_preview**: When ``include_content`` is false, the API returns ``content_preview`` (leading markdown) without loading full bodies in the query.
    """
    try:
        # Get pages
        crawler = WebCrawler()
        pages = crawler.get_site_pages(
            site_id,
            limit=limit,
            include_chunks=include_chunks,
            offset=offset,
            include_content=include_content,
            content_chars=content_chars,
            preview_chars=preview_chars,
        )

        # Get site name
        db_client = SupabaseClient()
        site = db_client.get_site_by_id(site_id)
        if not site:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Site with ID {site_id} not found"
            )

        # Convert to Page model
        page_list = []
        for page in pages:
            page_list.append(Page.from_dict(page))

        return PageList(
            pages=page_list,
            count=len(page_list),
            site_id=site_id,
            site_name=site["name"]
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Error getting site pages: {str(e)}"
        )
