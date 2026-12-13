-- The overlap table's primary key already indexes the other endpoint.
CREATE INDEX catalogue_graph_overlap_second
ON catalogue_graph_overlap (second_node, first_node);
