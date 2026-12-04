if (new URLSearchParams(location.search).has('view')) {
  location.replace('/workbench' + location.search + location.hash);
}
